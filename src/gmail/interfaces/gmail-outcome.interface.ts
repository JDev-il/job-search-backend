/** What started a pass over the mailbox. */
export type PassTrigger = 'push' | 'catch-up' | 'backfill';

/** `running` is only ever seen on a pass that is in flight, or one whose process died. */
export type PassStatus = 'running' | 'complete' | 'partial' | 'failed';

/**
 * What became of one message. Stored as plain text, not a database enum, so a
 * later stage can add a value without a migration.
 *  - suggested: a suggested action exists for it (new, or already there)
 *  - applied:   the rules changed an application's status on their own
 *  - no-action: read and settled with nothing to do (see `reason`)
 *  - failed:     could not be processed; due another try (see MAX_MESSAGE_ATTEMPTS)
 *  - unverified: still could not be processed after MAX_MESSAGE_ATTEMPTS tries, so no verdict
 *                exists for it. It no longer holds the cursor and is not fetched again. It is
 *                the list to review, and to re-drive (delete its row, then run a backfill).
 *  - filtered:   the sender is a marketing or alert sender in the registry (see `senderClass*`):
 *                nothing was classified or changed. `reason` is `sender-<class>`.
 */
export type MessageOutcomeKind =
  | 'suggested'
  | 'applied'
  | 'no-action'
  | 'failed'
  | 'unverified'
  | 'filtered';

/** One message's result. Ids, labels and numbers only: never mail text. */
export interface MessageOutcome {
  outcome: MessageOutcomeKind;
  /** A short code saying why (e.g. `job-closed`, `fetch-failed:500`), never free text from the mail or an error. */
  reason?: string;
  intent?: string;
  confidence?: number;
  source?: string;
  escalationReason?: string;
  escalationOutcome?: string;
  suggestedActionId?: number;
  /** What the sender registry said about the sender when this was decided (a snapshot, not a reference). Absent: unknown or not looked up. */
  senderClass?: string;
  senderClassSource?: string;
  senderClassStatus?: string;
}

/** What is stored about a message from an earlier pass. */
export interface MessageState {
  outcome: string;
  attempts: number;
  updatedAt: Date;
}
