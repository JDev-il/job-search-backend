import { MessageState } from '../interfaces/gmail-outcome.interface';
import { dispositionOf, MAX_MESSAGE_ATTEMPTS, RETRY_AFTER_MS } from './message-state';

describe('dispositionOf', () => {
  const NOW = Date.UTC(2026, 10, 24, 12, 0, 0);
  const state = (outcome: string, attempts: number, agoMs: number): MessageState => ({
    outcome, attempts, updatedAt: new Date(NOW - agoMs),
  });

  it('processes a message nothing is known about', () => {
    expect(dispositionOf(undefined, NOW)).toBe('process');
  });

  it.each(['suggested', 'applied', 'no-action', 'unverified', 'filtered'])('treats %s as settled, however old or new', (outcome) => {
    expect(dispositionOf(state(outcome, 1, 0), NOW)).toBe('settled');
    expect(dispositionOf(state(outcome, 1, 30 * 24 * 3600_000), NOW)).toBe('settled');
  });

  it('defers a failed message until the retry delay has passed', () => {
    expect(dispositionOf(state('failed', 1, 0), NOW)).toBe('deferred');
    expect(dispositionOf(state('failed', 1, RETRY_AFTER_MS - 1), NOW)).toBe('deferred');
  });

  it('retries a failed message once the delay has passed (the boundary itself is due)', () => {
    expect(dispositionOf(state('failed', 1, RETRY_AFTER_MS), NOW)).toBe('process');
    expect(dispositionOf(state('failed', MAX_MESSAGE_ATTEMPTS - 1, RETRY_AFTER_MS * 100), NOW)).toBe('process');
  });

  it('parks a `failed` row that is at the attempt cap, however long ago (a guard: processing writes `unverified` there)', () => {
    expect(dispositionOf(state('failed', MAX_MESSAGE_ATTEMPTS, 0), NOW)).toBe('parked');
    expect(dispositionOf(state('failed', MAX_MESSAGE_ATTEMPTS + 5, RETRY_AFTER_MS * 100), NOW)).toBe('parked');
  });

  it('keeps the numbers the design settled on: three attempts, five minutes apart', () => {
    expect(MAX_MESSAGE_ATTEMPTS).toBe(3);
    expect(RETRY_AFTER_MS).toBe(5 * 60_000);
  });
});
