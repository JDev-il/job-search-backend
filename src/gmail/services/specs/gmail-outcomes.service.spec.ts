import { GmailOutcomesService } from '../gmail-outcomes.service';

describe('GmailOutcomesService', () => {
  const build = () => {
    const passes = {
      create: jest.fn().mockImplementation((v) => v),
      save: jest.fn().mockImplementation(async (v) => ({ ...v, id: 12 })),
      update: jest.fn().mockResolvedValue(undefined),
    };
    const outcomes = {
      find: jest.fn().mockResolvedValue([]),
      upsert: jest.fn().mockResolvedValue(undefined),
    };
    const service = new GmailOutcomesService(passes as any, outcomes as any);
    return { service, passes, outcomes };
  };

  describe('openPass', () => {
    it('opens a running pass and returns its id', async () => {
      const { service, passes } = build();

      const id = await service.openPass({ userId: 3, triggeredBy: 'push', cursorBefore: '100', announcedHistoryId: '200', messageCount: 4 });

      expect(id).toBe(12);
      expect(passes.save).toHaveBeenCalledWith(expect.objectContaining({
        userId: 3, triggeredBy: 'push', status: 'running', cursorBefore: '100', announcedHistoryId: '200', messageCount: 4,
      }));
    });

    it('stores a missing cursor or announced id as null (a backfill has neither)', async () => {
      const { service, passes } = build();

      await service.openPass({ userId: 3, triggeredBy: 'backfill', messageCount: 1 });

      expect(passes.save).toHaveBeenCalledWith(expect.objectContaining({ cursorBefore: null, announcedHistoryId: null }));
    });
  });

  describe('closePass', () => {
    it('stamps the end time and writes every field, absent ones as null', async () => {
      const { service, passes } = build();

      await service.closePass(12, { status: 'partial' });

      const [id, values] = passes.update.mock.calls[0];
      expect(id).toBe(12);
      expect(values).toMatchObject({ status: 'partial', readToHistoryId: null, committedCursor: null, skippedCount: 0 });
      expect(values.finishedAt).toBeInstanceOf(Date);
    });

    it('records where the read ended and the cursor that was stored', async () => {
      const { service, passes } = build();

      await service.closePass(12, { status: 'complete', readToHistoryId: '260', committedCursor: '260', skippedCount: 2 });

      expect(passes.update.mock.calls[0][1]).toMatchObject({ status: 'complete', readToHistoryId: '260', committedCursor: '260', skippedCount: 2 });
    });
  });

  describe('statesFor', () => {
    it('does not query for an empty list', async () => {
      const { service, outcomes } = build();

      expect((await service.statesFor(3, [])).size).toBe(0);
      expect(outcomes.find).not.toHaveBeenCalled();
    });

    it('asks once, for this user and these messages, and returns the states by message id', async () => {
      const { service, outcomes } = build();
      const updatedAt = new Date();
      outcomes.find.mockResolvedValue([{ gmailMessageId: 'm2', outcome: 'failed', attempts: 2, updatedAt }]);

      const states = await service.statesFor(3, ['m1', 'm2']);

      expect(outcomes.find).toHaveBeenCalledTimes(1);
      const arg = outcomes.find.mock.calls[0][0];
      expect(arg.where.userId).toBe(3);
      expect(arg.where.gmailMessageId.value).toEqual(['m1', 'm2']);
      expect(states.get('m2')).toEqual({ outcome: 'failed', attempts: 2, updatedAt });
      expect(states.has('m1')).toBe(false);
    });
  });

  describe('record', () => {
    it('upserts on (user, message), so a retry replaces the earlier attempt instead of adding a row', async () => {
      const { service, outcomes } = build();

      await service.record({ userId: 3, messageId: 'm1', passId: 12, attempts: 2, result: { outcome: 'suggested', suggestedActionId: 41 } });

      const [values, options] = outcomes.upsert.mock.calls[0];
      expect(options).toMatchObject({ conflictPaths: ['userId', 'gmailMessageId'] });
      expect(values).toMatchObject({ userId: 3, gmailMessageId: 'm1', passId: 12, attempts: 2, outcome: 'suggested', suggestedActionId: 41 });
      expect(values.updatedAt).toBeInstanceOf(Date);
    });

    it('writes every column, absent ones as null, so a retry that succeeds cannot keep the failed attempt\'s reason', async () => {
      const { service, outcomes } = build();

      await service.record({ userId: 3, messageId: 'm1', passId: 12, attempts: 2, result: { outcome: 'applied' } });

      expect(outcomes.upsert.mock.calls[0][0]).toMatchObject({
        reason: null, intent: null, confidence: null, source: null,
        escalationReason: null, escalationOutcome: null, suggestedActionId: null,
        senderClass: null, senderClassSource: null, senderClassStatus: null,
      });
    });

    it('keeps what the sender registry said, as a copy of the verdict', async () => {
      const { service, outcomes } = build();

      await service.record({
        userId: 3, messageId: 'm1', passId: 12, attempts: 1,
        result: { outcome: 'filtered', reason: 'sender-marketing', senderClass: 'marketing', senderClassSource: 'llm', senderClassStatus: 'unverified' },
      });

      expect(outcomes.upsert.mock.calls[0][0]).toMatchObject({
        outcome: 'filtered', reason: 'sender-marketing',
        senderClass: 'marketing', senderClassSource: 'llm', senderClassStatus: 'unverified',
      });
    });

    it('keeps the classifier\'s numbers and labels', async () => {
      const { service, outcomes } = build();

      await service.record({
        userId: 3, messageId: 'm1', passId: null, attempts: 1,
        result: { outcome: 'no-action', reason: 'no-candidates', intent: 'rejection', confidence: 0.6, source: 'llm', escalationReason: 'no-signal', escalationOutcome: 'model-answered' },
      });

      expect(outcomes.upsert.mock.calls[0][0]).toMatchObject({
        passId: null, reason: 'no-candidates', intent: 'rejection', confidence: 0.6, source: 'llm',
        escalationReason: 'no-signal', escalationOutcome: 'model-answered',
      });
    });
  });
});
