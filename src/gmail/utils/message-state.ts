import { MessageState } from '../interfaces/gmail-outcome.interface';

/** A message that keeps failing is tried this many times, then parked. */
export const MAX_MESSAGE_ATTEMPTS = 3;

/**
 * A failed message is not tried again for this long. Without it a burst of
 * pushes, or one short outage, would spend all the attempts within a minute.
 */
export const RETRY_AFTER_MS = 5 * 60_000;

/**
 * What a pass does with a message it meets again:
 *  - process:  never seen, or failed and due for another try
 *  - settled:  already has a final outcome (`unverified` included); not fetched again
 *  - parked:   a `failed` row that has reached the attempt cap. Processing writes `unverified`
 *              at the cap, so this is a guard for a row left over from a lower or higher cap:
 *              it is not fetched again and does not hold the cursor back
 *  - deferred: failed recently; not fetched yet, and it still holds the cursor back
 */
export type MessageDisposition = 'process' | 'settled' | 'parked' | 'deferred';

export function dispositionOf(state: MessageState | undefined, now: number): MessageDisposition {
  if (!state) return 'process';
  if (state.outcome !== 'failed') return 'settled';
  if (state.attempts >= MAX_MESSAGE_ATTEMPTS) return 'parked';
  return now - state.updatedAt.getTime() < RETRY_AFTER_MS ? 'deferred' : 'process';
}
