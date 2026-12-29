import { ApplicationStatus } from '../../../applications/enums/application-status.enum';
import { SENDER_REGISTRY_SEED_JOB_BOARDS, SENDER_REGISTRY_SEED_PLATFORMS } from '../../../migrations/1795530000000-AddSenderRegistry';
import { GmailHistoryExpiredException } from '../../exceptions/gmail-history-expired.exception';
import { GmailProcessingService } from '../gmail-processing.service';
import { SenderRegistryService } from '../sender-registry.service';

type StoredState = { outcome: string; attempts: number; updatedAt: Date };

/**
 * An in-memory stand-in for the outcome record. `seed` is what earlier passes
 * left behind (by Gmail message id); `recorded` is what this run wrote.
 */
const fakeOutcomes = (seed: Record<string, StoredState> = {}) => {
  const states = new Map<string, StoredState>(Object.entries(seed));
  const recorded: Array<{ userId: number; messageId: string; passId: number | null; attempts: number; result: any }> = [];
  return {
    states,
    recorded,
    openPass: jest.fn().mockResolvedValue(77),
    closePass: jest.fn().mockResolvedValue(undefined),
    statesFor: jest.fn().mockImplementation(async (_userId: number, ids: string[]) =>
      new Map(ids.filter((id) => states.has(id)).map((id) => [id, states.get(id)!] as const))),
    record: jest.fn().mockImplementation(async (input: any) => {
      recorded.push(input);
      states.set(input.messageId, { outcome: input.result.outcome, attempts: input.attempts, updatedAt: new Date() });
    }),
  };
};

/**
 * The real registry service over a stub table: the seeded platforms and job boards, plus any rows a test
 * adds (`extra`: [domain, class, source?, status?]). A sender with no row is unknown to the registry.
 */
type RegistryRow = [domain: string, cls: string, source?: string, status?: string];
const fakeRegistry = (extra: RegistryRow[] = [], find?: jest.Mock) => {
  const rows: RegistryRow[] = [
    ...SENDER_REGISTRY_SEED_PLATFORMS.map((d): RegistryRow => [d, 'platform', 'seed']),
    ...SENDER_REGISTRY_SEED_JOB_BOARDS.map((d): RegistryRow => [d, 'job_board', 'seed']),
    ...extra,
  ];
  const table = rows.map(([domain, cls, source = 'manual', status = 'verified'], i) => ({ id: i + 1, domain, class: cls, source, status }));
  return new SenderRegistryService({ find: find ?? jest.fn().mockResolvedValue(table) } as any);
};

describe('GmailProcessingService.processNotification', () => {
  const SUBJECT = 'Your interview with Acme';
  const BODY = 'Hi Jonathan, we would like to invite you to a final round on Tuesday.';

  it('never writes an email subject or body to the logs', async () => {
    const userService = {
      findByGmailEmail: jest.fn().mockResolvedValue({ userId: 3, gmailHistoryId: '100' }),
      updateGmailHistoryId: jest.fn().mockResolvedValue(undefined),
    };
    const gmailApiService = {
      readHistory: jest.fn().mockResolvedValue({ messageIds: ['m1'] }),
      fetchMessage: jest.fn().mockResolvedValue({
        messageId: 'm1',
        threadId: 't1',
        subject: SUBJECT,
        bodyText: BODY,
        senderDomain: 'acme.com',
      }),
    };
    const classificationService = {
      classify: jest.fn().mockResolvedValue({ intent: 'unknown', confidence: 0.1, source: 'rules' }),
    };
    const service = new GmailProcessingService(
      userService as any,
      gmailApiService as any,
      classificationService as any,
      {} as any,
      {} as any,
      fakeOutcomes() as any,
      fakeRegistry() as any,
    );

    const logged: string[] = [];
    for (const level of ['log', 'debug', 'verbose', 'warn', 'error'] as const) {
      jest.spyOn((service as any).logger, level).mockImplementation((msg: unknown) => {
        logged.push(String(msg));
      });
    }

    await service.processNotification('me@gmail.com', '200');

    expect(classificationService.classify).toHaveBeenCalledTimes(1); // the message really went through
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) {
      expect(line).not.toContain(SUBJECT);
      expect(line).not.toContain('final round');
    }
    expect(userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '200', expect.stringContaining('@'));
  });
});

describe('GmailProcessingService.processNotification: stale history cursor', () => {
  const build = (readHistory: jest.Mock) => {
    const userService = {
      findByGmailEmail: jest.fn().mockResolvedValue({ userId: 3, gmailHistoryId: '100' }),
      updateGmailHistoryId: jest.fn().mockResolvedValue(undefined),
    };
    const gmailApiService = { readHistory, fetchMessage: jest.fn() };
    const service = new GmailProcessingService(
      userService as any,
      gmailApiService as any,
      { classify: jest.fn() } as any,
      {} as any,
      {} as any,
      fakeOutcomes() as any,
      fakeRegistry() as any,
    );
    const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    return { service, userService, gmailApiService, warn };
  };

  it('restarts from the notification instead of failing every later push when Gmail has dropped the history', async () => {
    const { service, userService, gmailApiService, warn } = build(
      jest.fn().mockRejectedValue(new GmailHistoryExpiredException()),
    );

    await expect(service.processNotification('me@gmail.com', '900')).resolves.toBeUndefined();

    expect(userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '900', expect.stringContaining('@'));
    expect(gmailApiService.fetchMessage).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('expired'));
  });

  it('keeps the cursor and rethrows on any other failure, so the range is retried on the next push', async () => {
    const boom = new Error('socket hang up');
    const { service, userService } = build(jest.fn().mockRejectedValue(boom));

    await expect(service.processNotification('me@gmail.com', '900')).rejects.toBe(boom);

    expect(userService.updateGmailHistoryId).not.toHaveBeenCalled();
  });
});

describe('GmailProcessingService.processNotification: where the cursor lands', () => {
  const build = (read: { messageIds: string[]; readToHistoryId?: string }) => {
    const userService = {
      findByGmailEmail: jest.fn().mockResolvedValue({ userId: 3, gmailHistoryId: '100' }),
      updateGmailHistoryId: jest.fn().mockResolvedValue(undefined),
    };
    const gmailApiService = { readHistory: jest.fn().mockResolvedValue(read), fetchMessage: jest.fn() };
    const service = new GmailProcessingService(
      userService as any,
      gmailApiService as any,
      { classify: jest.fn() } as any,
      {} as any,
      {} as any,
      fakeOutcomes() as any,
      fakeRegistry() as any,
    );
    jest.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
    return { service, userService };
  };

  it('moves the cursor to where the read reached, so mail that landed before the read is not read again', async () => {
    const { service, userService } = build({ messageIds: [], readToHistoryId: '260' });

    await service.processNotification('me@gmail.com', '200'); // the push announced 200, the read reached 260

    expect(userService.updateGmailHistoryId).toHaveBeenCalledTimes(1);
    expect(userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '260', expect.stringContaining('@'));
  });

  it('does not let an announced id that is ahead of what Gmail returned skip the mail in between', async () => {
    const { service, userService } = build({ messageIds: [], readToHistoryId: '150' });

    await service.processNotification('me@gmail.com', '900');

    expect(userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '150', expect.stringContaining('@'));
  });

  it('falls back to the announced id when Gmail gave no read position', async () => {
    const { service, userService } = build({ messageIds: [] });

    await service.processNotification('me@gmail.com', '200');

    expect(userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '200', expect.stringContaining('@'));
  });
});

describe('GmailProcessingService.processNotification: overlapping notifications', () => {
  /** readHistory that stays pending until released, so a pass can be held "in flight". */
  const gate = () => {
    let release!: () => void;
    const promise = new Promise<{ messageIds: string[] }>((resolve) => { release = () => resolve({ messageIds: [] }); });
    return { promise, release };
  };

  const build = (readHistory: jest.Mock) => {
    const userService = {
      findByGmailEmail: jest.fn().mockImplementation(async (email: string) => ({ userId: email === 'a@gmail.com' ? 1 : 2, gmailHistoryId: '100' })),
      updateGmailHistoryId: jest.fn().mockResolvedValue(undefined),
    };
    const service = new GmailProcessingService(
      userService as any,
      { readHistory, fetchMessage: jest.fn() } as any,
      { classify: jest.fn() } as any,
      {} as any,
      {} as any,
      fakeOutcomes() as any,
      fakeRegistry() as any,
    );
    jest.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
    jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    return { service, userService };
  };

  it('folds a burst of notifications for one mailbox into a single follow-up pass instead of re-reading the same range for each', async () => {
    const first = gate();
    const readHistory = jest.fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue({ messageIds: [] });
    const { service, userService } = build(readHistory);

    const running = service.processNotification('a@gmail.com', '200');
    await Promise.resolve();
    await service.processNotification('a@gmail.com', '300'); // returns at once, a pass is running
    await service.processNotification('a@gmail.com', '400');
    expect(readHistory).toHaveBeenCalledTimes(1);

    first.release();
    await running;

    expect(readHistory).toHaveBeenCalledTimes(2); // not 3
    expect(userService.updateGmailHistoryId).toHaveBeenLastCalledWith(1, '400', expect.stringContaining('@')); // the follow-up carried the latest id
  });

  it('does not make one mailbox wait for another', async () => {
    const first = gate();
    const readHistory = jest.fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue({ messageIds: [] });
    const { service, userService } = build(readHistory);

    const running = service.processNotification('a@gmail.com', '200');
    await Promise.resolve();
    await service.processNotification('b@gmail.com', '250'); // different mailbox: runs now

    expect(readHistory).toHaveBeenCalledTimes(2);
    expect(userService.updateGmailHistoryId).toHaveBeenCalledWith(2, '250', expect.stringContaining('@'));

    first.release();
    await running;
  });

  it('lets the next notification run after a failed pass', async () => {
    const readHistory = jest.fn()
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValue({ messageIds: [] });
    const { service, userService } = build(readHistory);

    await expect(service.processNotification('a@gmail.com', '200')).rejects.toThrow('socket hang up');
    await service.processNotification('a@gmail.com', '300');

    expect(userService.updateGmailHistoryId).toHaveBeenCalledWith(1, '300', expect.stringContaining('@'));
  });
});

describe('GmailProcessingService: message handling policy', () => {
  const email = (id: string, over: Record<string, unknown> = {}) => ({
    messageId: id, threadId: `t-${id}`, subject: 's', bodyText: 'b', senderDomain: 'acme.com', ...over,
  });
  const http = (status: number, data?: unknown) =>
    Object.assign(new Error(`status ${status}`), { response: { status, data }, config: { url: 'https://gmail/x' } });
  const rules = (suggestedStatus = 'Rejected') => ({ intent: 'rejection', confidence: 0.9, source: 'rules', suggestedStatus });
  const llm = (suggestedStatus = 'Rejected') => ({ intent: 'rejection', confidence: 0.6, source: 'llm', suggestedStatus });

  const build = (over: { ids?: string[]; fetchMessage?: jest.Mock; classify?: jest.Mock; linked?: any; existing?: any; states?: Record<string, StoredState>; createResult?: any; registry?: SenderRegistryService; candidates?: any[] } = {}) => {
    const outcomes = fakeOutcomes(over.states);
    const userService = {
      findByGmailEmail: jest.fn().mockResolvedValue({ userId: 3, gmailHistoryId: '100' }),
      updateGmailHistoryId: jest.fn().mockResolvedValue(undefined),
    };
    const gmailApiService = {
      readHistory: jest.fn().mockResolvedValue({ messageIds: over.ids ?? ['m1'] }),
      fetchMessage: over.fetchMessage ?? jest.fn().mockImplementation(async (_u: number, id: string) => email(id)),
      listRecentMessageIds: jest.fn().mockResolvedValue(over.ids ?? ['m1']),
    };
    const classificationService = { classify: over.classify ?? jest.fn().mockResolvedValue(rules()) };
    const jobSearchService = {
      findByThreadId: jest.fn().mockResolvedValue(over.linked ?? null),
      findMatchingApplication: jest.fn().mockResolvedValue(over.existing ?? null),
      findLinkCandidates: jest.fn().mockResolvedValue(over.candidates ?? []),
      setStatus: jest.fn().mockResolvedValue(undefined),
    };
    const suggestedActionsService = { create: jest.fn().mockResolvedValue('createResult' in over ? over.createResult : { id: 41 }) };
    const service = new GmailProcessingService(
      userService as any, gmailApiService as any, classificationService as any, jobSearchService as any, suggestedActionsService as any,
      outcomes as any, over.registry ?? fakeRegistry(),
    );
    for (const level of ['log', 'debug', 'warn', 'error'] as const) {
      jest.spyOn((service as any).logger, level).mockImplementation(() => undefined);
    }
    return { service, userService, gmailApiService, classificationService, jobSearchService, suggestedActionsService, outcomes };
  };

  describe('which mail may reach the model', () => {
    // The model is only for mail the rules could not settle. Mail the rules
    // saw nothing in is sent to it only when the sender is a platform that
    // really carries application mail (ATS, HR, assessment), not a job board.
    const allowedFor = async (senderDomain?: string) => {
      const { service, classificationService } = build({
        fetchMessage: jest.fn().mockResolvedValue(email('m1', { senderDomain })),
      });
      await service.processNotification('me@gmail.com', '200');
      return classificationService.classify.mock.calls[0][1]?.llmWithoutRuleMatch;
    };

    it.each(['greenhouse.io', 'eu.lever.co', 'myworkdayjobs.com', 'hackerrank.com', 'comeet-notifications.com'])(
      'allows it for the platform %s',
      async (domain) => expect(await allowedFor(domain)).toBe(true),
    );

    it.each(['acme.com', 'google.com', 'accounts.google.com', 'github.com'])(
      'holds it for the ordinary sender %s',
      async (domain) => expect(await allowedFor(domain)).toBe(false),
    );

    it.each(['indeed.com', 'il.indeed.com', 'linkedin.com', 'glassdoor.com', 'alljobs.co.il', 'drushim.co.il', 'jobmaster.co.il'])(
      'holds it for the job board %s: alerts and chat notices, not applications',
      async (domain) => expect(await allowedFor(domain)).toBe(false),
    );

    it('holds it for a look-alike of a platform domain', async () => {
      expect(await allowedFor('evilgreenhouse.io')).toBe(false);
    });

    it('holds it when the sender has no domain', async () => {
      expect(await allowedFor(undefined)).toBe(false);
    });

    it.each([
      ['greenhouse.io', true],
      ['acme.com', false],
      ['indeed.com', false],
    ])('holds weakly matched mail to the same rule: from %s the model may read it: %s', async (domain, expected) => {
      const { service, classificationService } = build({
        fetchMessage: jest.fn().mockResolvedValue(email('m1', { senderDomain: domain })),
      });

      await service.processNotification('me@gmail.com', '200');

      expect(classificationService.classify.mock.calls[0][1]?.llmForWeakEvidence).toBe(expected);
    });

    it('does nothing with a mail the model was not allowed to read: no suggested action, no edit', async () => {
      const { service, suggestedActionsService, jobSearchService } = build({
        classify: jest.fn().mockResolvedValue({ intent: 'unknown', confidence: 0, source: 'rules' }),
      });

      await service.processNotification('me@gmail.com', '200');

      expect(suggestedActionsService.create).not.toHaveBeenCalled();
      expect(jobSearchService.setStatus).not.toHaveBeenCalled();
    });

    it('logs where each answer came from (counts only, never content), so held mail can be measured', async () => {
      const { service } = build({ classify: jest.fn().mockResolvedValue({ intent: 'unknown', confidence: 0, source: 'rules' }) });

      await service.processNotification('me@gmail.com', '200');

      expect((service as any).logger.log).toHaveBeenCalledWith(expect.stringMatching(/\[m1\].*source=rules.*domain=acme\.com/));
    });
  });

  describe('what the sender decides', () => {
    const run = (b: { service: any }) => b.service.processNotification('me@gmail.com', '200');
    const from = (domain: string | undefined, over: Record<string, unknown> = {}) =>
      jest.fn().mockResolvedValue(email('m1', { senderDomain: domain, ...over }));
    const candidates = [{ jobId: 7, companyName: 'Acme', status: ApplicationStatus.AWAITING_RESPONSE, applicationDate: new Date('2026-11-01') }];
    const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

    describe('a marketing or alert sender in the registry', () => {
      it.each(['marketing', 'alert'])('settles mail from a %s sender as filtered: nothing is classified, routed or changed', async (cls) => {
        const b = build({ registry: fakeRegistry([['mailer.com', cls, 'llm', 'unverified']]), fetchMessage: from('news.mailer.com') });

        await run(b);

        expect(b.classificationService.classify).not.toHaveBeenCalled();
        expect(b.jobSearchService.findByThreadId).not.toHaveBeenCalled();
        expect(b.suggestedActionsService.create).not.toHaveBeenCalled();
        expect(b.jobSearchService.setStatus).not.toHaveBeenCalled();
        expect(b.outcomes.recorded).toEqual([
          expect.objectContaining({
            attempts: 1,
            result: { outcome: 'filtered', reason: `sender-${cls}`, senderClass: cls, senderClassSource: 'llm', senderClassStatus: 'unverified' },
          }),
        ]);
        expect(b.userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '200', expect.stringContaining('@')); // settled: it does not hold the cursor
      });

      it('is not looked at again by a later pass', async () => {
        const b = build({
          registry: fakeRegistry([['mailer.com', 'marketing']]),
          states: { m1: { outcome: 'filtered', attempts: 1, updatedAt: minutesAgo(60) } },
        });

        await run(b);

        expect(b.gmailApiService.fetchMessage).not.toHaveBeenCalled();
        expect(b.outcomes.closePass).toHaveBeenCalledWith(77, expect.objectContaining({ skippedCount: 1 }));
      });
    });

    describe('a platform or job board in the registry', () => {
      it.each(['greenhouse.io', 'indeed.com'])('routes mail from %s by thread, with the sender marked as an ATS in the evidence', async (domain) => {
        const b = build({ fetchMessage: from(domain), candidates });

        await run(b);

        expect(b.suggestedActionsService.create).toHaveBeenCalledWith(expect.objectContaining({
          type: 'LINK_THREAD_TO_APPLICATION',
          evidence: expect.objectContaining({ isAtsDomain: true }),
        }));
        expect(b.jobSearchService.findMatchingApplication).not.toHaveBeenCalled(); // no match on the domain: it says nothing about the employer
      });

      it('marks an employer that is not a platform as not an ATS, and matches it on the domain first', async () => {
        const b = build({ fetchMessage: from('acme.com'), candidates });

        await run(b);

        expect(b.jobSearchService.findMatchingApplication).toHaveBeenCalledWith(3, 'acme');
        expect(b.suggestedActionsService.create).toHaveBeenCalledWith(expect.objectContaining({
          type: 'LINK_THREAD_TO_APPLICATION',
          evidence: expect.objectContaining({ isAtsDomain: false }),
        }));
      });

      it('is annotation only for a job board: the mail is classified by the rules, and the record says what the registry said', async () => {
        const b = build({ fetchMessage: from('indeed.com'), candidates });

        await run(b);

        expect(b.classificationService.classify).toHaveBeenCalledTimes(1);
        expect(b.outcomes.recorded[0].result).toMatchObject({
          outcome: 'suggested', senderClass: 'job_board', senderClassSource: 'seed', senderClassStatus: 'verified',
        });
      });
    });

    describe('a sender the registry does not know', () => {
      const unknown = (over: Record<string, unknown> = {}) =>
        from('stripe-recruiting.io', { senderDisplayName: 'Jane Smith', subject: 'Following up on your application', ...over });

      it('is classified exactly as it always was: the model is not let in, and the record carries no sender columns', async () => {
        const b = build({ fetchMessage: unknown() });

        await run(b);

        expect(b.classificationService.classify).toHaveBeenCalledTimes(1);
        expect(b.classificationService.classify.mock.calls[0][1]).toEqual({ llmWithoutRuleMatch: false, llmForWeakEvidence: false });
        expect(b.outcomes.recorded[0].result).not.toHaveProperty('senderClass');
        expect(b.outcomes.recorded[0].result.outcome).not.toBe('filtered');
      });

      it('is routed on its domain label as before, whatever the display name says', async () => {
        const b = build({ fetchMessage: unknown({ senderDisplayName: 'Jane Smith', senderDomain: 'careers.stripe-recruiting.io' }), candidates });

        await run(b);

        expect(b.jobSearchService.findMatchingApplication).toHaveBeenCalledWith(3, 'stripe-recruiting');
      });

      it('never holds the mail: the cursor moves, and a pass that only met unknown senders is complete', async () => {
        const b = build({
          ids: ['m1', 'm2'], fetchMessage: jest.fn().mockImplementation(async (_u: number, id: string) =>
            email(id, { senderDomain: 'somebody-new.io', senderDisplayName: 'Jane Smith' }))
        });

        await run(b);

        expect(b.classificationService.classify).toHaveBeenCalledTimes(2);
        expect(b.userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '200', expect.stringContaining('@'));
        expect(b.outcomes.closePass).toHaveBeenCalledWith(77, expect.objectContaining({ status: 'complete' }));
      });
    });

    describe('an employer the registry has a row for', () => {
      it('is classified as before, and the record says what the registry said', async () => {
        const b = build({ registry: fakeRegistry([['acme.com', 'employer', 'manual', 'verified']]) });

        await run(b);

        expect(b.classificationService.classify).toHaveBeenCalledTimes(1);
        expect(b.classificationService.classify.mock.calls[0][1]).toEqual({ llmWithoutRuleMatch: false, llmForWeakEvidence: false });
        expect(b.outcomes.recorded[0].result).toMatchObject({ senderClass: 'employer', senderClassSource: 'manual', senderClassStatus: 'verified' });
      });

      it('is matched on its own domain, not routed by thread like a platform', async () => {
        const b = build({ registry: fakeRegistry([['acme.com', 'employer', 'manual']]), candidates });

        await run(b);

        expect(b.jobSearchService.findMatchingApplication).toHaveBeenCalledWith(3, 'acme');
      });
    });

    describe('mail in a script the pipeline cannot read', () => {
      const noSignal = jest.fn().mockResolvedValue({ intent: 'unknown', confidence: 0, source: 'rules' });

      it('is recorded as unsupported-language, not no-status, when the rules find nothing in a mostly non-Latin subject', async () => {
        const b = build({ fetchMessage: from('acme.com', { subject: 'זימון לראיון עבודה' }), classify: noSignal });

        await run(b);

        expect(b.outcomes.recorded[0].result).toMatchObject({ outcome: 'no-action', reason: 'unsupported-language' });
      });

      it.each([
        ['an English subject', 'Your application status'],
        ['a Latin-script subject in another language', 'Invitación a una entrevista'],
        ['an English subject with a foreign name in it', 'Interview with דוד כהן'],
      ])('stays no-status for %s', async (_label, subject) => {
        const b = build({ fetchMessage: from('acme.com', { subject }), classify: noSignal });

        await run(b);

        expect(b.outcomes.recorded[0].result).toMatchObject({ outcome: 'no-action', reason: 'no-status' });
      });
    });

    describe('attempts', () => {
      it('keep counting from the stored number when a failure comes back', async () => {
        const b = build({
          states: { m1: { outcome: 'failed', attempts: 1, updatedAt: minutesAgo(10) } },
          fetchMessage: jest.fn().mockRejectedValue(http(500)),
        });

        await run(b);

        expect(b.outcomes.recorded.map((r) => [r.result.outcome, r.attempts])).toEqual([['failed', 2]]);
      });
    });

    describe('when the registry cannot be read', () => {
      const down = () => fakeRegistry([], jest.fn().mockRejectedValue(new Error('connection refused')));

      it('stops the pass and keeps the cursor: reading every sender as unknown would be worse than waiting', async () => {
        const b = build({ ids: ['m1', 'm2'], registry: down() });

        await expect(run(b)).rejects.toThrow(/Sender registry unavailable: connection refused/);

        expect(b.gmailApiService.fetchMessage).toHaveBeenCalledTimes(1); // m2 was never attempted
        expect(b.userService.updateGmailHistoryId).not.toHaveBeenCalled();
        expect(b.classificationService.classify).not.toHaveBeenCalled();
      });

      it('records nothing for the message and does not count it as an attempt', async () => {
        const b = build({ registry: down() });

        await expect(run(b)).rejects.toThrow();

        expect(b.outcomes.recorded).toEqual([]);
        expect(b.outcomes.closePass).toHaveBeenCalledWith(77, expect.objectContaining({ status: 'failed' }));
      });
    });
  });

  describe('failures', () => {
    it('stops and keeps the cursor when Gmail rate-limits mid-batch, instead of dropping the remaining messages one by one', async () => {
      const fetchMessage = jest.fn()
        .mockResolvedValueOnce(email('m1'))
        .mockRejectedValueOnce(http(429));
      const { service, userService, classificationService } = build({ ids: ['m1', 'm2', 'm3'], fetchMessage });

      await expect(service.processNotification('me@gmail.com', '200')).rejects.toMatchObject({ response: { status: 429 } });

      expect(fetchMessage).toHaveBeenCalledTimes(2); // m3 was never attempted
      expect(classificationService.classify).toHaveBeenCalledTimes(1);
      expect(userService.updateGmailHistoryId).not.toHaveBeenCalled();
    });

    it('treats a rate-limited classifier call the same way', async () => {
      const { service, userService } = build({ classify: jest.fn().mockRejectedValue(http(429)) });

      await expect(service.processNotification('me@gmail.com', '200')).rejects.toMatchObject({ response: { status: 429 } });

      expect(userService.updateGmailHistoryId).not.toHaveBeenCalled();
    });

    it('keeps going past a message that fails for its own reasons, but holds the cursor while that message is still due another try', async () => {
      const fetchMessage = jest.fn()
        .mockRejectedValueOnce(http(500))
        .mockResolvedValueOnce(email('m2'));
      const { service, userService, classificationService, outcomes } = build({ ids: ['m1', 'm2'], fetchMessage });

      await service.processNotification('me@gmail.com', '200');

      expect(classificationService.classify).toHaveBeenCalledTimes(1); // m2 was still processed
      expect(userService.updateGmailHistoryId).not.toHaveBeenCalled();
      expect(outcomes.recorded.map((r) => [r.messageId, r.result.outcome, r.attempts])).toEqual([
        ['m1', 'failed', 1],
        ['m2', 'no-action', 1],
      ]);
    });

    it('says plainly in the log when a message failed and will be tried again', async () => {
      const { service } = build({ fetchMessage: jest.fn().mockRejectedValue(http(500)) });
      const error = jest.spyOn((service as any).logger, 'error');

      await service.processNotification('me@gmail.com', '200');

      expect(error).toHaveBeenCalledWith(expect.stringMatching(/m1.*will retry \(attempt 1 of 3\)/s));
    });
  });

  describe('the outcome record', () => {
    const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
    const run = (b: { service: any }, options: { queueOnly?: boolean } = {}) =>
      b.service.processNotification('me@gmail.com', '200', options);
    const open = { jobId: 7, companyName: 'Acme', status: ApplicationStatus.AWAITING_RESPONSE };

    describe('what is written for each message', () => {
      it('records an auto-applied change as applied, with what the classifier said', async () => {
        const b = build({ existing: open });
        await run(b);

        expect(b.outcomes.recorded).toEqual([
          expect.objectContaining({
            userId: 3, messageId: 'm1', passId: 77, attempts: 1,
            result: { outcome: 'applied', intent: 'rejection', confidence: 0.9, source: 'rules', escalationReason: undefined, escalationOutcome: undefined },
          }),
        ]);
      });

      it('records a queued suggestion as suggested, with the id of the suggested action', async () => {
        const b = build({ existing: open, classify: jest.fn().mockResolvedValue(llm()) });
        await run(b);

        expect(b.outcomes.recorded[0].result).toMatchObject({ outcome: 'suggested', suggestedActionId: 41, source: 'llm' });
      });

      it('still records suggested when the suggested action already existed (a duplicate)', async () => {
        const b = build({ existing: open, classify: jest.fn().mockResolvedValue(llm()), createResult: null });
        await run(b);

        expect(b.outcomes.recorded[0].result).toMatchObject({ outcome: 'suggested', reason: 'already-suggested' });
        expect(b.outcomes.recorded[0].result.suggestedActionId).toBeUndefined();
      });

      it('records why the classifier did not settle the mail', async () => {
        const classify = jest.fn().mockResolvedValue({ ...llm(), escalation: { reason: 'no-signal', outcome: 'model-answered' } });
        const b = build({ existing: open, classify });
        await run(b);

        expect(b.outcomes.recorded[0].result).toMatchObject({ escalationReason: 'no-signal', escalationOutcome: 'model-answered' });
      });

      it.each([
        ['an application that is already closed', { existing: { ...open, status: ApplicationStatus.DECIDED_TO_PASS } }, 'job-closed'],
        ['an application that already has the suggested status', { existing: open, classify: jest.fn().mockResolvedValue(rules(ApplicationStatus.AWAITING_RESPONSE)) }, 'already-status'],
        ['mail whose intent maps to no status', { classify: jest.fn().mockResolvedValue({ intent: 'newsletter', confidence: 0.8, source: 'rules' }) }, 'no-status'],
        ['mail with no sender domain', { fetchMessage: jest.fn().mockResolvedValue(email('m1', { senderDomain: undefined })) }, 'no-sender-domain'],
        ['mail with no application and no candidate to link', {}, 'no-candidates'],
      ])('records %s as no-action, with the reason', async (_label, over, reason) => {
        const b = build(over as any);
        await run(b);

        expect(b.outcomes.recorded[0].result).toMatchObject({ outcome: 'no-action', reason });
      });

      it('stores ids, labels and numbers only: never the subject or the body', async () => {
        const SUBJECT = 'Your interview with Acme';
        const BODY = 'Hi Jonathan, we would like to invite you to a final round on Tuesday.';
        const b = build({ existing: open, fetchMessage: jest.fn().mockResolvedValue(email('m1', { subject: SUBJECT, bodyText: BODY })) });
        await run(b);

        const everything = JSON.stringify([b.outcomes.recorded, b.outcomes.openPass.mock.calls, b.outcomes.closePass.mock.calls]);
        expect(everything).not.toContain(SUBJECT);
        expect(everything).not.toContain('Jonathan');
        expect(everything).not.toContain('Tuesday');
      });
    });

    describe('mail an earlier pass already dealt with', () => {
      it('does not fetch or classify a message that already has a final outcome, and counts it as skipped', async () => {
        const b = build({ ids: ['m1', 'm2'], states: { m1: { outcome: 'suggested', attempts: 1, updatedAt: minutesAgo(60) } } });
        await run(b);

        expect(b.gmailApiService.fetchMessage).toHaveBeenCalledTimes(1);
        expect(b.gmailApiService.fetchMessage).toHaveBeenCalledWith(3, 'm2');
        expect(b.outcomes.closePass).toHaveBeenCalledWith(77, expect.objectContaining({ status: 'complete', skippedCount: 1 }));
        expect(b.userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '200', expect.stringContaining('@'));
      });

      it('asks for the stored outcomes of the whole batch in one query', async () => {
        const b = build({ ids: ['m1', 'm2', 'm3'] });
        await run(b);

        expect(b.outcomes.statesFor).toHaveBeenCalledTimes(1);
        expect(b.outcomes.statesFor).toHaveBeenCalledWith(3, ['m1', 'm2', 'm3']);
      });

      it('applies the same rule to a backfill, so recent mail already handled is not fetched again', async () => {
        const b = build({ ids: ['m1', 'm2'], states: { m2: { outcome: 'no-action', attempts: 1, updatedAt: minutesAgo(60) } } });
        await b.service.backfillRecent(3);

        expect(b.gmailApiService.fetchMessage).toHaveBeenCalledTimes(1);
        expect(b.gmailApiService.fetchMessage).toHaveBeenCalledWith(3, 'm1');
      });
    });

    describe('a message that fails', () => {
      const failing = (states: Record<string, StoredState>) =>
        build({ states, fetchMessage: jest.fn().mockRejectedValue(http(500)) });

      it('is recorded as failed with a short reason, and holds the cursor', async () => {
        const b = failing({});
        await run(b);

        expect(b.outcomes.recorded[0]).toMatchObject({ messageId: 'm1', attempts: 1, result: { outcome: 'failed', reason: 'fetch-failed:500' } });
        expect(b.userService.updateGmailHistoryId).not.toHaveBeenCalled();
        expect(b.outcomes.closePass).toHaveBeenCalledWith(77, expect.objectContaining({ status: 'partial', committedCursor: undefined }));
      });

      it('names the stage that failed, so a classifier fault is told from a fetch fault', async () => {
        const b = build({ classify: jest.fn().mockRejectedValue(new Error('boom')) });
        await run(b);

        expect(b.outcomes.recorded[0].result).toMatchObject({ outcome: 'failed', reason: 'classify-failed' });
      });

      it('is not fetched again before the retry delay, and still holds the cursor', async () => {
        const b = failing({ m1: { outcome: 'failed', attempts: 1, updatedAt: minutesAgo(1) } });
        await run(b);

        expect(b.gmailApiService.fetchMessage).not.toHaveBeenCalled();
        expect(b.outcomes.recorded).toEqual([]);
        expect(b.userService.updateGmailHistoryId).not.toHaveBeenCalled();
      });

      it('is tried again once the retry delay has passed, and the cursor moves when the retry succeeds', async () => {
        const b = build({ states: { m1: { outcome: 'failed', attempts: 1, updatedAt: minutesAgo(10) } } });
        await run(b);

        expect(b.gmailApiService.fetchMessage).toHaveBeenCalledTimes(1);
        expect(b.outcomes.recorded[0]).toMatchObject({ attempts: 2, result: { outcome: 'no-action' } });
        expect(b.userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '200', expect.stringContaining('@'));
      });

      it('is stored as unverified on its third failure, with the reason kept: the cursor moves on, and the log says so', async () => {
        const b = failing({ m1: { outcome: 'failed', attempts: 2, updatedAt: minutesAgo(10) } });
        const error = jest.spyOn((b.service as any).logger, 'error');
        await run(b);

        expect(b.outcomes.recorded[0]).toMatchObject({ attempts: 3, result: { outcome: 'unverified', reason: 'fetch-failed:500' } });
        expect(error).toHaveBeenCalledWith(expect.stringMatching(/m1.*unverified after 3 attempts/s));
        expect(b.userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '200', expect.stringContaining('@'));
      });

      it('is still `failed`, not unverified, on the attempts before the last', async () => {
        const b = failing({ m1: { outcome: 'failed', attempts: 1, updatedAt: minutesAgo(10) } });
        await run(b);

        expect(b.outcomes.recorded[0]).toMatchObject({ attempts: 2, result: { outcome: 'failed' } });
      });

      it('is left alone once unverified: not fetched, and it no longer holds the cursor', async () => {
        const b = failing({ m1: { outcome: 'unverified', attempts: 3, updatedAt: minutesAgo(600) } });
        await run(b);

        expect(b.gmailApiService.fetchMessage).not.toHaveBeenCalled();
        expect(b.userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '200', expect.stringContaining('@'));
        expect(b.outcomes.closePass).toHaveBeenCalledWith(77, expect.objectContaining({ status: 'complete', skippedCount: 1 }));
      });

      it('also leaves alone a `failed` row that already sits at the attempt cap (a guard: processing no longer writes one)', async () => {
        const b = failing({ m1: { outcome: 'failed', attempts: 3, updatedAt: minutesAgo(600) } });
        await run(b);

        expect(b.gmailApiService.fetchMessage).not.toHaveBeenCalled();
        expect(b.userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '200', expect.stringContaining('@'));
        expect(b.outcomes.closePass).toHaveBeenCalledWith(77, expect.objectContaining({ status: 'complete', skippedCount: 1 }));
      });

      it('does not hold the cursor for a message Gmail no longer has (404): it is settled, not failed', async () => {
        const b = build({ fetchMessage: jest.fn().mockRejectedValue(http(404)) });
        const error = jest.spyOn((b.service as any).logger, 'error');
        await run(b);

        expect(b.outcomes.recorded[0].result).toEqual({ outcome: 'no-action', reason: 'message-gone' });
        expect(error).not.toHaveBeenCalled();
        expect(b.userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '200', expect.stringContaining('@'));
      });

      it('does not count a rate limit as an attempt: nothing is recorded for that message and the pass is closed as failed', async () => {
        const b = build({ ids: ['m1', 'm2'], fetchMessage: jest.fn().mockRejectedValue(http(429)) });

        await expect(run(b)).rejects.toMatchObject({ response: { status: 429 } });

        expect(b.outcomes.recorded).toEqual([]);
        expect(b.outcomes.closePass).toHaveBeenCalledWith(77, expect.objectContaining({ status: 'failed' }));
        expect(b.userService.updateGmailHistoryId).not.toHaveBeenCalled();
      });

      it('keeps the count of messages it skipped when the pass fails halfway', async () => {
        const b = build({
          ids: ['m1', 'm2', 'm3'],
          states: { m1: { outcome: 'no-action', attempts: 1, updatedAt: minutesAgo(600) } },
          fetchMessage: jest.fn().mockRejectedValue(http(429)),
        });

        await expect(run(b)).rejects.toMatchObject({ response: { status: 429 } });

        expect(b.outcomes.closePass).toHaveBeenCalledWith(77, expect.objectContaining({ status: 'failed', skippedCount: 1 }));
      });
    });

    describe('the record of the pass itself', () => {
      it('opens a pass for a push with where it started and what was announced, and closes it complete with the cursor it stored', async () => {
        const b = build({ ids: ['m1', 'm2'] });
        await run(b);

        expect(b.outcomes.openPass).toHaveBeenCalledWith({
          userId: 3, triggeredBy: 'push', cursorBefore: '100', announcedHistoryId: '200', messageCount: 2,
        });
        expect(b.outcomes.closePass).toHaveBeenCalledWith(77, { status: 'complete', readToHistoryId: undefined, committedCursor: '200', skippedCount: 0 });
      });

      it('tags a catch-up pass as such', async () => {
        const b = build();
        await run(b, { queueOnly: true });

        expect(b.outcomes.openPass).toHaveBeenCalledWith(expect.objectContaining({ triggeredBy: 'catch-up' }));
      });

      it('tags a backfill as such, with no cursor to speak of', async () => {
        const b = build({ ids: ['m1'] });
        await b.service.backfillRecent(3);

        expect(b.outcomes.openPass).toHaveBeenCalledWith({ userId: 3, triggeredBy: 'backfill', messageCount: 1 });
        expect(b.outcomes.closePass).toHaveBeenCalledWith(77, { status: 'complete', skippedCount: 0 });
      });

      it('records nothing for a read that found no mail, and still moves the cursor', async () => {
        const b = build({ ids: [] });
        await run(b);

        expect(b.outcomes.openPass).not.toHaveBeenCalled();
        expect(b.userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '200', expect.stringContaining('@'));
      });

      it('closes the pass as failed and keeps the cursor when the cursor write itself fails', async () => {
        const b = build();
        b.userService.updateGmailHistoryId.mockRejectedValue(new Error('db down'));

        await expect(run(b)).rejects.toThrow('db down');

        expect(b.outcomes.closePass).toHaveBeenCalledWith(77, expect.objectContaining({ status: 'failed' }));
      });

      it('treats a failure to write an outcome as a failure of the pass, not of the message: the cursor stays', async () => {
        const b = build();
        b.outcomes.record.mockRejectedValue(new Error('db down'));

        await expect(run(b)).rejects.toThrow('db down');

        expect(b.userService.updateGmailHistoryId).not.toHaveBeenCalled();
        expect(b.outcomes.closePass).toHaveBeenCalledWith(77, expect.objectContaining({ status: 'failed' }));
      });

      it('lets the original error through even when closing the pass record fails too', async () => {
        const b = build({ fetchMessage: jest.fn().mockRejectedValue(http(429)) });
        b.outcomes.closePass.mockRejectedValue(new Error('db down'));

        await expect(run(b)).rejects.toMatchObject({ response: { status: 429 } });
      });
    });
  });

  describe('automatic changes', () => {
    const linked = (status: string) => ({ jobId: 9, companyName: 'Acme', status });

    it.each([
      ApplicationStatus.REJECTED,
      ApplicationStatus.CONTRACT_ACCEPTED,
      ApplicationStatus.ARCHIVED,
      ApplicationStatus.PASSED,
    ])('never touches an application the user has closed (%s)', async (status) => {
      const { service, jobSearchService, suggestedActionsService } = build({
        linked: linked(status),
        classify: jest.fn().mockResolvedValue(rules(ApplicationStatus.AWAITING_RESPONSE)),
      });

      await service.processNotification('me@gmail.com', '200');

      expect(jobSearchService.setStatus).not.toHaveBeenCalled();
      expect(suggestedActionsService.create).not.toHaveBeenCalled();
    });

    it('does nothing when the application already has the suggested status', async () => {
      const { service, jobSearchService, suggestedActionsService } = build({
        linked: linked(ApplicationStatus.AWAITING_RESPONSE),
        classify: jest.fn().mockResolvedValue(llm(ApplicationStatus.AWAITING_RESPONSE)),
      });

      await service.processNotification('me@gmail.com', '200');

      expect(jobSearchService.setStatus).not.toHaveBeenCalled();
      expect(suggestedActionsService.create).not.toHaveBeenCalled();
    });

    it('still auto-applies a clear rules match on an open application (unchanged behaviour)', async () => {
      const { service, jobSearchService, suggestedActionsService } = build({
        linked: linked(ApplicationStatus.AWAITING_RESPONSE),
        classify: jest.fn().mockResolvedValue(rules(ApplicationStatus.REJECTED)),
      });

      await service.processNotification('me@gmail.com', '200');

      expect(jobSearchService.setStatus).toHaveBeenCalledWith(3, 9, ApplicationStatus.REJECTED);
      expect(suggestedActionsService.create).not.toHaveBeenCalled();
    });

    const reviewOnly = (suggestedStatus = 'Rejected') => ({ ...rules(suggestedStatus), confidence: 0.6, reviewOnly: true });

    it('only suggests a review-only answer on a thread already linked to an application', async () => {
      const { service, jobSearchService, suggestedActionsService } = build({
        linked: linked(ApplicationStatus.AWAITING_RESPONSE),
        classify: jest.fn().mockResolvedValue(reviewOnly(ApplicationStatus.REJECTED)),
      });

      await service.processNotification('me@gmail.com', '200');

      expect(jobSearchService.setStatus).not.toHaveBeenCalled();
      expect(suggestedActionsService.create).toHaveBeenCalledTimes(1);
    });

    it('only suggests a review-only answer on an application matched by company name', async () => {
      const { service, jobSearchService, suggestedActionsService } = build({
        existing: { jobId: 9, companyName: 'Acme', status: ApplicationStatus.AWAITING_RESPONSE },
        classify: jest.fn().mockResolvedValue(reviewOnly(ApplicationStatus.REJECTED)),
      });

      await service.processNotification('me@gmail.com', '200');

      expect(jobSearchService.setStatus).not.toHaveBeenCalled();
      expect(suggestedActionsService.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('which company a sender is matched against', () => {
    const open = { jobId: 9, companyName: 'Acme', status: ApplicationStatus.AWAITING_RESPONSE };

    const matchedAgainst = async (senderDomain: string) => {
      const { service, jobSearchService } = build({
        fetchMessage: jest.fn().mockResolvedValue(email('m1', { senderDomain })),
        existing: open,
        classify: jest.fn().mockResolvedValue(rules(ApplicationStatus.REJECTED)),
      });
      await service.processNotification('me@gmail.com', '200');
      return jobSearchService.findMatchingApplication.mock.calls[0]?.[1];
    };

    it.each([
      ['careers.acme.com', 'acme'],
      ['acme.co.il', 'acme'],
      ['jobs.acme.co.il', 'acme'],
      ['mail.acme.co.uk', 'acme'],
      ['recruiting.acme.com.au', 'acme'],
    ])('%s is looked up as "%s" (never "co" or "com", which would match almost any application)', async (domain, expected) => {
      expect(await matchedAgainst(domain)).toBe(expected);
    });

    it('suggests the real company for a new application on a two-part domain', async () => {
      const { service, suggestedActionsService } = build({
        fetchMessage: jest.fn().mockResolvedValue(email('m1', { senderDomain: 'hr.newco.co.il' })),
        classify: jest.fn().mockResolvedValue({ intent: 'confirmation', confidence: 0.9, source: 'rules', suggestedStatus: ApplicationStatus.AWAITING_RESPONSE }),
      });

      await service.processNotification('me@gmail.com', '200');

      expect(suggestedActionsService.create).toHaveBeenCalledWith(expect.objectContaining({ question: expect.stringContaining('"newco"') }));
    });
  });

  describe('stale pass', () => {
    it('lets a new notification take over a pass stuck for too long, and the stuck pass cannot release the new pass\'s lock', async () => {
      const gate = () => { let release!: () => void; const promise = new Promise<{ messageIds: string[] }>((r) => { release = () => r({ messageIds: [] }); }); return { promise, release }; };
      const stuck = gate();
      const second = gate();
      const { service, gmailApiService } = build();
      gmailApiService.readHistory
        .mockReturnValueOnce(stuck.promise)
        .mockReturnValueOnce(second.promise)
        .mockResolvedValue({ messageIds: [] });
      const now = jest.spyOn(Date, 'now');
      now.mockReturnValue(1_000_000);

      const firstPass = service.processNotification('me@gmail.com', '200');
      await Promise.resolve();
      now.mockReturnValue(1_000_000 + 21 * 60_000);
      const takeover = service.processNotification('me@gmail.com', '300'); // would queue forever without takeover
      await Promise.resolve();
      expect(gmailApiService.readHistory).toHaveBeenCalledTimes(2);

      stuck.release(); // the old pass finally ends...
      await firstPass;
      await service.processNotification('me@gmail.com', '400'); // ...but the takeover pass still owns the mailbox, so this queues
      expect(gmailApiService.readHistory).toHaveBeenCalledTimes(2);

      second.release();
      await takeover;
      expect(gmailApiService.readHistory).toHaveBeenCalledTimes(3); // the queued 400 ran as the follow-up
      now.mockRestore();
    });
  });

  describe('catch-up pass (queueOnly)', () => {
    const open = { jobId: 9, companyName: 'Acme', status: ApplicationStatus.AWAITING_RESPONSE };
    const gate = () => { let release!: () => void; const promise = new Promise<{ messageIds: string[] }>((r) => { release = () => r({ messageIds: [] }); }); return { promise, release }; };

    it('only queues suggested actions, never edits the table, and still moves the cursor', async () => {
      const { service, userService, jobSearchService, suggestedActionsService } = build({
        linked: open,
        classify: jest.fn().mockResolvedValue(rules(ApplicationStatus.REJECTED)), // live, this would auto-apply
      });

      await service.processNotification('me@gmail.com', '500', { queueOnly: true });

      expect(jobSearchService.setStatus).not.toHaveBeenCalled();
      expect(suggestedActionsService.create).toHaveBeenCalledTimes(1);
      expect(userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '500', expect.stringContaining('@'));
    });

    it('has nothing to add to a pass that is already running: it neither starts another nor leaves a follow-up', async () => {
      const first = gate();
      const { service, gmailApiService } = build();
      gmailApiService.readHistory.mockReturnValueOnce(first.promise).mockResolvedValue({ messageIds: [] });

      const running = service.processNotification('me@gmail.com', '200');
      await Promise.resolve();
      await service.processNotification('me@gmail.com', '300', { queueOnly: true });
      first.release();
      await running;

      expect(gmailApiService.readHistory).toHaveBeenCalledTimes(1);
    });

    it('does not make a push that arrives meanwhile queue-only: its follow-up pass is live', async () => {
      const first = gate();
      const { service, gmailApiService, jobSearchService } = build({
        linked: open,
        classify: jest.fn().mockResolvedValue(rules(ApplicationStatus.REJECTED)),
      });
      gmailApiService.readHistory.mockReturnValueOnce(first.promise).mockResolvedValue({ messageIds: ['m1'] });

      const catchUp = service.processNotification('me@gmail.com', '200', { queueOnly: true });
      await Promise.resolve();
      await service.processNotification('me@gmail.com', '300'); // a real push, queued behind the catch-up
      first.release();
      await catchUp;

      expect(jobSearchService.setStatus).toHaveBeenCalledWith(3, 9, ApplicationStatus.REJECTED);
    });
  });

  describe('backfill', () => {
    it('replays the recent mail oldest-first and only ever queues suggested actions, never edits the table', async () => {
      const { service, jobSearchService, suggestedActionsService, gmailApiService } = build({
        ids: ['old', 'new'],
        linked: { jobId: 9, companyName: 'Acme', status: ApplicationStatus.AWAITING_RESPONSE },
        classify: jest.fn().mockResolvedValue(rules(ApplicationStatus.REJECTED)), // a rules match: live, this would auto-apply
      });

      await service.backfillRecent(3);

      expect(gmailApiService.listRecentMessageIds).toHaveBeenCalledWith(3, 7, 50);
      expect(gmailApiService.fetchMessage.mock.calls.map(([, id]: [number, string]) => id)).toEqual(['old', 'new']);
      expect(jobSearchService.setStatus).not.toHaveBeenCalled();
      expect(suggestedActionsService.create).toHaveBeenCalledTimes(2);
    });

    it('also queues, rather than applies, when the mail matches an application by company name', async () => {
      const open = { jobId: 9, companyName: 'Acme', status: ApplicationStatus.AWAITING_RESPONSE };
      const { service, jobSearchService, suggestedActionsService } = build({
        existing: open, // no linked thread: this goes through findMatchingApplication
        classify: jest.fn().mockResolvedValue(rules(ApplicationStatus.REJECTED)),
      });

      await service.backfillRecent(3);

      expect(jobSearchService.setStatus).not.toHaveBeenCalled();
      expect(suggestedActionsService.create).toHaveBeenCalledTimes(1);
    });

    it('control: the same company-name match from live mail still auto-applies', async () => {
      const open = { jobId: 9, companyName: 'Acme', status: ApplicationStatus.AWAITING_RESPONSE };
      const { service, jobSearchService, suggestedActionsService } = build({
        existing: open,
        classify: jest.fn().mockResolvedValue(rules(ApplicationStatus.REJECTED)),
      });

      await service.processNotification('me@gmail.com', '200');

      expect(jobSearchService.setStatus).toHaveBeenCalledWith(3, 9, ApplicationStatus.REJECTED);
      expect(suggestedActionsService.create).not.toHaveBeenCalled();
    });

    it('allows one backfill per user per cooldown window', () => {
      const { service } = build();
      jest.spyOn(service, 'backfillRecent').mockResolvedValue(undefined);
      const now = jest.spyOn(Date, 'now');

      now.mockReturnValue(5_000_000);
      expect(service.tryStartBackfill(3)).toBe(true);
      now.mockReturnValue(5_000_000 + 60_000);
      expect(service.tryStartBackfill(3)).toBe(false); // too soon
      expect(service.tryStartBackfill(4)).toBe(true); // another user is unaffected
      now.mockReturnValue(5_000_000 + 16 * 60_000);
      expect(service.tryStartBackfill(3)).toBe(true);
      now.mockRestore();
    });
  });
});
