import { Logger } from '@nestjs/common';
import { Not } from 'typeorm';
import { SenderEntry } from '../../interfaces/sender-registry.interface';
import {
  SENDER_REGISTRY_CACHE_TTL_MS,
  SenderRegistryService,
  domainCandidates,
  normaliseDomain,
} from '../sender-registry.service';

const row = (domain: string, over: Record<string, unknown> = {}) => ({
  id: 1, domain, class: 'platform', source: 'seed', status: 'verified', createdAt: new Date(), updatedAt: new Date(), ...over,
});

describe('normaliseDomain', () => {
  it('lower-cases, trims and drops a trailing dot', () => {
    expect(normaliseDomain('  Careers.Acme.COM. ')).toBe('careers.acme.com');
  });

  it.each([undefined, null, '', 'localhost', 'a b.com', 'user@acme.com', 'acme..com', '.acme.com', 'acme.com/path', 'http://acme.com', 'acme.com:25', 'a,b.com'])(
    'refuses %p',
    (value) => expect(normaliseDomain(value as any)).toBeNull(),
  );

  it('accepts what real sender domains contain: underscores and non-Latin labels', () => {
    expect(normaliseDomain('em_123.Greenhouse.io')).toBe('em_123.greenhouse.io');
    expect(normaliseDomain('מדרושים.co.il')).toBe('מדרושים.co.il');
  });
});

describe('domainCandidates', () => {
  it('lists the domain and each parent, most specific first', () => {
    expect(domainCandidates('a.b.example.com')).toEqual(['a.b.example.com', 'b.example.com', 'example.com']);
  });

  it('never offers the bare top-level label', () => {
    expect(domainCandidates('example.com')).toEqual(['example.com']);
    expect(domainCandidates('com')).toEqual([]);
  });

  it('never offers a registry suffix such as co.il', () => {
    expect(domainCandidates('drushim.co.il')).toEqual(['drushim.co.il']);
    expect(domainCandidates('mail.drushim.co.il')).toEqual(['mail.drushim.co.il', 'drushim.co.il']);
    expect(domainCandidates('co.il')).toEqual([]);
  });

  it('is empty for something that is not a domain', () => {
    expect(domainCandidates('not a domain')).toEqual([]);
    expect(domainCandidates(undefined)).toEqual([]);
  });
});

describe('SenderRegistryService', () => {
  const build = (rows: any[] = []) => {
    const repo = {
      find: jest.fn().mockResolvedValue(rows),
      query: jest.fn().mockResolvedValue([{ id: 7 }]),
    };
    const service = new SenderRegistryService(repo as any);
    return { service, repo };
  };

  let now = 1_000_000;
  beforeEach(() => {
    now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('lookup', () => {
    const entries = [
      row('greenhouse.io'),
      row('indeed.com', { class: 'job_board' }),
      row('drushim.co.il', { class: 'job_board' }),
    ];

    it('finds the listed domain itself', async () => {
      const { service } = build(entries);
      expect(await service.lookup('greenhouse.io')).toEqual({ domain: 'greenhouse.io', class: 'platform', source: 'seed', status: 'verified' });
    });

    it('finds a listed parent of a subdomain', async () => {
      const { service } = build(entries);
      expect((await service.lookup('il.indeed.com'))?.class).toBe('job_board');
      expect((await service.lookup('MAIL.Drushim.co.il'))?.domain).toBe('drushim.co.il');
    });

    it.each(['evilgreenhouse.io', 'greenhouse.io.evil.com', 'notindeed.com', 'greenhouse.com', 'co.il'])(
      'does not mistake %s for a listed domain',
      async (domain) => {
        const { service } = build(entries);
        expect(await service.lookup(domain)).toBeNull();
      },
    );

    it('prefers the most specific listed domain', async () => {
      const { service } = build([row('example.com'), row('careers.example.com', { class: 'employer', source: 'manual' })]);
      expect((await service.lookup('mail.careers.example.com'))?.class).toBe('employer');
      expect((await service.lookup('mail.example.com'))?.class).toBe('platform');
    });

    it('answers null, without asking the database, for something that is not a domain', async () => {
      const { service, repo } = build(entries);
      for (const value of [undefined, null, '', 'not a domain', 'com']) expect(await service.lookup(value as any)).toBeNull();
      expect(repo.find).not.toHaveBeenCalled();
    });

    it('asks the database to leave out disabled entries', async () => {
      const { service, repo } = build(entries);
      await service.lookup('greenhouse.io');
      expect(repo.find).toHaveBeenCalledWith({ where: { status: Not('disabled') } });
    });

    it('ignores a row whose class, source or status is not a known value, and says so without naming mail', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { service } = build([row('typo.com', { id: 9, class: 'platfrom' }), row('greenhouse.io')]);
      expect(await service.lookup('typo.com')).toBeNull();
      expect((await service.lookup('greenhouse.io'))?.class).toBe('platform');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('row 9');
    });

    it('throws a database failure instead of answering "unknown"', async () => {
      const { service, repo } = build();
      repo.find.mockRejectedValueOnce(new Error('relation "sender_registry" does not exist'));
      await expect(service.lookup('greenhouse.io')).rejects.toThrow('does not exist');
    });
  });

  describe('the snapshot', () => {
    it('reads the table once for many lookups', async () => {
      const { service, repo } = build([row('greenhouse.io')]);
      await service.lookup('greenhouse.io');
      await service.lookup('lever.co');
      await service.lookup('a.greenhouse.io');
      expect(repo.find).toHaveBeenCalledTimes(1);
    });

    it('reads the table once for lookups that start together', async () => {
      const { service, repo } = build([row('greenhouse.io')]);
      await Promise.all([service.lookup('greenhouse.io'), service.lookup('lever.co'), service.lookup('x.greenhouse.io')]);
      expect(repo.find).toHaveBeenCalledTimes(1);
    });

    it('reads again once the time to live has passed, and not before', async () => {
      const { service, repo } = build([row('greenhouse.io')]);
      await service.lookup('greenhouse.io');
      now += SENDER_REGISTRY_CACHE_TTL_MS - 1;
      await service.lookup('greenhouse.io');
      expect(repo.find).toHaveBeenCalledTimes(1);
      now += 1;
      await service.lookup('greenhouse.io');
      expect(repo.find).toHaveBeenCalledTimes(2);
    });

    it('does not keep a failed read: the next lookup tries again', async () => {
      const { service, repo } = build([row('greenhouse.io')]);
      repo.find.mockRejectedValueOnce(new Error('connection lost'));
      await expect(service.lookup('greenhouse.io')).rejects.toThrow('connection lost');
      expect((await service.lookup('greenhouse.io'))?.class).toBe('platform');
      expect(repo.find).toHaveBeenCalledTimes(2);
    });

    it('does not keep a read that began before a write', async () => {
      const { service, repo } = build();
      let release!: (rows: any[]) => void;
      repo.find
        .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }))
        .mockResolvedValueOnce([row('lever.co')]);

      const early = service.lookup('lever.co');           // starts the first read
      await service.upsert({ domain: 'lever.co', class: 'platform', source: 'manual' });   // a write lands meanwhile
      release([]);                                       // the old read finishes with the old table
      expect(await early).toBeNull();                    // its caller got what it read ...
      expect((await service.lookup('lever.co'))?.class).toBe('platform');   // ... but nobody else is served it
      expect(repo.find).toHaveBeenCalledTimes(2);
    });

    it('lets a lookup join the read that began after the write, not start a third one', async () => {
      const { service, repo } = build();
      const releases: Array<(rows: any[]) => void> = [];
      repo.find.mockImplementation(() => new Promise((resolve) => { releases.push(resolve); }));

      const a = service.lookup('lever.co');            // read A starts
      service.invalidate();                            // a write lands: A is stale
      const b = service.lookup('lever.co');            // read B starts
      releases[0]([]);                                 // A finishes first ...
      await new Promise((resolve) => setImmediate(resolve));   // ... and its clean-up runs
      const c = service.lookup('lever.co');            // must join B
      releases[1]([row('lever.co')]);

      expect(await a).toBeNull();
      expect((await b)?.class).toBe('platform');
      expect((await c)?.class).toBe('platform');
      expect(repo.find).toHaveBeenCalledTimes(2);
    });
  });

  describe('upsert', () => {
    it('writes a normalised domain and answers true', async () => {
      const { service, repo } = build();
      expect(await service.upsert({ domain: ' Careers.Acme.COM ', class: 'employer', source: 'manual' })).toBe(true);
      expect(repo.query.mock.calls[0][1]).toEqual(['careers.acme.com', 'employer', 'manual', 'verified']);
    });

    it('marks a model-added entry unverified unless told otherwise', async () => {
      const { service, repo } = build();
      await service.upsert({ domain: 'acme.com', class: 'employer', source: 'llm' });
      await service.upsert({ domain: 'acme.com', class: 'employer', source: 'llm', status: 'verified' });
      expect(repo.query.mock.calls[0][1][3]).toBe('unverified');
      expect(repo.query.mock.calls[1][1][3]).toBe('verified');
    });

    it('answers false when the row was kept as it was', async () => {
      const { service, repo } = build();
      repo.query.mockResolvedValueOnce([]);
      expect(await service.upsert({ domain: 'acme.com', class: 'employer', source: 'llm' })).toBe(false);
    });

    it('lets a model-added row replace only a model-added row (the guard is in the statement)', async () => {
      const { service, repo } = build();
      await service.upsert({ domain: 'acme.com', class: 'employer', source: 'llm' });
      const sql: string = repo.query.mock.calls[0][0];
      expect(sql).toContain(`WHERE EXCLUDED."source" <> 'llm' OR "sender_registry"."source" = 'llm'`);
    });

    it.each([
      [{ domain: 'com' }],
      [{ domain: 'co.il' }],
      [{ domain: 'a b.com' }],
      [{ domain: 'user@acme.com' }],
      [{ domain: '' }],
      [{ class: 'platfrom' }],
      [{ source: 'seed' }],
      [{ source: 'robot' }],
      [{ status: 'maybe' }],
    ])('refuses %p and writes nothing', async (bad) => {
      const { service, repo } = build();
      await expect(service.upsert({ domain: 'acme.com', class: 'employer', source: 'manual', ...(bad as any) })).rejects.toThrow();
      expect(repo.query).not.toHaveBeenCalled();
    });

    it('makes the next lookup read the table again, but only when something was written', async () => {
      const { service, repo } = build([row('greenhouse.io')]);
      await service.lookup('greenhouse.io');
      repo.query.mockResolvedValueOnce([]);                                   // kept: nothing changed
      await service.upsert({ domain: 'greenhouse.io', class: 'employer', source: 'llm' });
      await service.lookup('greenhouse.io');
      expect(repo.find).toHaveBeenCalledTimes(1);
      await service.upsert({ domain: 'lever.co', class: 'platform', source: 'manual' });   // written
      await service.lookup('greenhouse.io');
      expect(repo.find).toHaveBeenCalledTimes(2);
    });
  });

  describe('list', () => {
    it('reads the table in domain order and maps the rows', async () => {
      const { service, repo } = build([row('a.com', { class: 'alert' }), row('b.com', { status: 'disabled' })]);
      const result: SenderEntry[] = await service.list();
      expect(repo.find).toHaveBeenCalledWith({ where: {}, order: { domain: 'ASC' } });
      expect(result).toEqual([
        { domain: 'a.com', class: 'alert', source: 'seed', status: 'verified' },
        { domain: 'b.com', class: 'platform', source: 'seed', status: 'disabled' },
      ]);
    });

    it('filters by class and status', async () => {
      const { service, repo } = build();
      await service.list({ class: 'marketing', status: 'unverified' });
      expect(repo.find).toHaveBeenCalledWith({ where: { class: 'marketing', status: 'unverified' }, order: { domain: 'ASC' } });
    });
  });
});
