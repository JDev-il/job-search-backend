/**
 * What a sender domain is, as far as the registry knows. Plain text in the
 * table (no DB enum, on purpose), so a later stage adds a value without a
 * migration; the guards in SenderRegistryService keep the text to these sets.
 */
export const SENDER_CLASSES = ['platform', 'job_board', 'marketing', 'alert', 'employer'] as const;
export type SenderClass = (typeof SENDER_CLASSES)[number];

/** Who added the entry. */
export const SENDER_SOURCES = ['seed', 'llm', 'manual'] as const;
export type SenderSource = (typeof SENDER_SOURCES)[number];

/**
 * Whether anyone confirmed the entry. `unverified` is in use right away (a
 * model-added entry), `disabled` is switched off without deleting it.
 */
export const SENDER_STATUSES = ['verified', 'unverified', 'disabled'] as const;
export type SenderStatus = (typeof SENDER_STATUSES)[number];

export interface SenderEntry {
  /** The listed domain. For a lookup result, the one that matched: the sender's own domain or a parent of it. */
  domain: string;
  class: SenderClass;
  source: SenderSource;
  status: SenderStatus;
}
