import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FindOptionsWhere, Not, Repository } from 'typeorm';
import { SECOND_LEVEL_DOMAIN_SUFFIXES } from '../constants/gmail-data';
import { SenderRegistryEntity } from '../entities/sender-registry.entity';
import {
  SENDER_CLASSES,
  SENDER_SOURCES,
  SENDER_STATUSES,
  SenderClass,
  SenderEntry,
  SenderSource,
  SenderStatus,
} from '../interfaces/sender-registry.interface';

/**
 * How long a read of the table is reused. A hand edit in the DB shows up after
 * at most this long; a write through this service shows up at once.
 */
export const SENDER_REGISTRY_CACHE_TTL_MS = 30_000;

// At least two non-empty labels with nothing in them that makes it an address, a URL or a list. Deliberately
// loose about what a label may contain (underscores appear in real sender domains, and so do non-Latin names):
// matching is by whole labels, so a strange label can only ever match itself.
const DOMAIN_SHAPE = /^[^\s.@/\\:<>"',;()[\]]+(?:\.[^\s.@/\\:<>"',;()[\]]+)+$/;

/** Lower case, trimmed, no trailing dot; null when it is not a plain domain name. */
export function normaliseDomain(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const domain = raw.trim().toLowerCase().replace(/\.+$/, '');
  return domain.length <= 255 && DOMAIN_SHAPE.test(domain) ? domain : null;
}

/**
 * The domains to try for a sender, most specific first: the domain itself and
 * each parent, never the bare top-level label and never a registry suffix such
 * as `co.il` (a row for it would claim every domain under it). Matching only
 * ever happens on whole labels, so `evilgreenhouse.io` is not `greenhouse.io`.
 */
export function domainCandidates(raw: string | null | undefined): string[] {
  const domain = normaliseDomain(raw);
  if (!domain) return [];
  const labels = domain.split('.');
  const candidates: string[] = [];
  for (let i = 0; i < labels.length - 1; i++) {
    const candidate = labels.slice(i).join('.');
    if (SECOND_LEVEL_DOMAIN_SUFFIXES.has(candidate)) break;
    candidates.push(candidate);
  }
  return candidates;
}

/**
 * The registry could not be read (the database is down or the table is missing). Distinct from "this
 * sender is not in the registry": a pass that meets it must stop and hold its cursor, because carrying on
 * would read every sender as unknown.
 */
export class SenderRegistryUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`Sender registry unavailable: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'SenderRegistryUnavailableError';
  }
}

const toEntry = (row: SenderRegistryEntity): SenderEntry => ({
  domain: row.domain,
  class: row.class,
  source: row.source,
  status: row.status,
});

const isKnown = <T extends string>(set: readonly T[], value: string): value is T => (set as readonly string[]).includes(value);

/**
 * The one place that touches the sender registry. Reads are served from a
 * short-lived snapshot of the whole table (a few dozen rows), so a pass asks
 * the database once, not once per message.
 */
@Injectable()
export class SenderRegistryService {
  private readonly logger = new Logger(SenderRegistryService.name);
  private snapshot: { loadedAt: number; entries: Map<string, SenderEntry> } | null = null;
  private loading: Promise<Map<string, SenderEntry>> | null = null;
  // Bumped by every write, so a read that began before a write is never kept.
  private generation = 0;

  constructor(
    @InjectRepository(SenderRegistryEntity)
    private readonly registry: Repository<SenderRegistryEntity>,
  ) { }

  /**
   * What the registry knows about this sender, or null when it knows nothing.
   * Null is "unknown", never "employer". Disabled entries are ignored, so the
   * next parent domain still gets its turn. A database failure is thrown as SenderRegistryUnavailableError.
   */
  async lookup(domain: string | null | undefined): Promise<SenderEntry | null> {
    const candidates = domainCandidates(domain);
    if (candidates.length === 0) return null;
    const entries = await this.entries();
    for (const candidate of candidates) {
      const hit = entries.get(candidate);
      if (hit) return hit;
    }
    return null;
  }

  /**
   * Adds or changes an entry. A model-added row can never replace one that a
   * person or the seed put there. Returns false when it was kept as it was.
   * The seed is written by the migration only.
   */
  async upsert(input: {
    domain: string;
    class: SenderClass;
    source: Exclude<SenderSource, 'seed'>;
    status?: SenderStatus;
  }): Promise<boolean> {
    const domain = normaliseDomain(input.domain);
    if (!domain || domainCandidates(domain)[0] !== domain) {
      throw new Error(`Not a registrable sender domain: ${String(input.domain).slice(0, 80)}`);
    }
    if (!isKnown(SENDER_CLASSES, input.class)) throw new Error(`Unknown sender class: ${String(input.class)}`);
    // Checked as plain text: the type already excludes 'seed', but a caller outside the type system may not.
    const source: string = input.source;
    if (!isKnown(SENDER_SOURCES, source) || source === 'seed') {
      throw new Error(`A sender entry can only be added by 'llm' or 'manual', not ${source.slice(0, 20)}`);
    }
    const status = input.status ?? (input.source === 'llm' ? 'unverified' : 'verified');
    if (!isKnown(SENDER_STATUSES, status)) throw new Error(`Unknown sender status: ${String(status)}`);

    const rows: unknown = await this.registry.query(
      `INSERT INTO "sender_registry" ("domain", "class", "source", "status")
       VALUES ($1, $2, $3, $4)
       ON CONFLICT ("domain") DO UPDATE
         SET "class" = EXCLUDED."class", "source" = EXCLUDED."source",
             "status" = EXCLUDED."status", "updated_at" = now()
         WHERE EXCLUDED."source" <> 'llm' OR "sender_registry"."source" = 'llm'
       RETURNING "id"`,
      [domain, input.class, input.source, status],
    );
    const written = Array.isArray(rows) && rows.length > 0;
    if (written) this.invalidate();
    return written;
  }

  /** Every entry, disabled ones included, by domain. Always read from the table. */
  async list(filter: { class?: SenderClass; status?: SenderStatus } = {}): Promise<SenderEntry[]> {
    const where: FindOptionsWhere<SenderRegistryEntity> = {};
    if (filter.class) where.class = filter.class;
    if (filter.status) where.status = filter.status;
    const rows = await this.registry.find({ where, order: { domain: 'ASC' } });
    return rows.map(toEntry);
  }

  /** Forget the snapshot; the next lookup reads the table again. */
  invalidate(): void {
    this.generation++;
    this.snapshot = null;
    this.loading = null;
  }

  private async entries(): Promise<Map<string, SenderEntry>> {
    if (this.snapshot && Date.now() - this.snapshot.loadedAt < SENDER_REGISTRY_CACHE_TTL_MS) {
      return this.snapshot.entries;
    }
    if (this.loading) return this.loading;

    const generation = this.generation;
    const run: Promise<Map<string, SenderEntry>> = this.load()
      .then((entries) => {
        if (generation === this.generation) this.snapshot = { loadedAt: Date.now(), entries };
        return entries;
      })
      .finally(() => {
        if (this.loading === run) this.loading = null;
      });
    this.loading = run;
    return run;
  }

  private async load(): Promise<Map<string, SenderEntry>> {
    let rows: SenderRegistryEntity[];
    try {
      rows = await this.registry.find({ where: { status: Not('disabled') } });
    } catch (error) {
      throw new SenderRegistryUnavailableError(error);
    }
    const entries = new Map<string, SenderEntry>();
    for (const row of rows) {
      const domain = normaliseDomain(row.domain);
      // A hand edit with a typo must not become a verdict nobody meant.
      if (!domain || !isKnown(SENDER_CLASSES, row.class) || !isKnown(SENDER_SOURCES, row.source) || !isKnown(SENDER_STATUSES, row.status)) {
        this.logger.warn(`Ignoring sender registry row ${row.id}: not a valid domain, class, source or status`);
        continue;
      }
      entries.set(domain, { ...toEntry(row), domain });
    }
    return entries;
  }
}
