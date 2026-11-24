import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { GmailHistoryExpiredException } from '../exceptions/gmail-history-expired.exception';
import { GmailProcessingService } from './gmail-processing.service';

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
    expect(userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '200');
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
    );
    const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    return { service, userService, gmailApiService, warn };
  };

  it('restarts from the notification instead of failing every later push when Gmail has dropped the history', async () => {
    const { service, userService, gmailApiService, warn } = build(
      jest.fn().mockRejectedValue(new GmailHistoryExpiredException()),
    );

    await expect(service.processNotification('me@gmail.com', '900')).resolves.toBeUndefined();

    expect(userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '900');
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
    );
    jest.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
    return { service, userService };
  };

  it('moves the cursor to where the read reached, so mail that landed before the read is not read again', async () => {
    const { service, userService } = build({ messageIds: [], readToHistoryId: '260' });

    await service.processNotification('me@gmail.com', '200'); // the push announced 200, the read reached 260

    expect(userService.updateGmailHistoryId).toHaveBeenCalledTimes(1);
    expect(userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '260');
  });

  it('does not let an announced id that is ahead of what Gmail returned skip the mail in between', async () => {
    const { service, userService } = build({ messageIds: [], readToHistoryId: '150' });

    await service.processNotification('me@gmail.com', '900');

    expect(userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '150');
  });

  it('falls back to the announced id when Gmail gave no read position', async () => {
    const { service, userService } = build({ messageIds: [] });

    await service.processNotification('me@gmail.com', '200');

    expect(userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '200');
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
    expect(userService.updateGmailHistoryId).toHaveBeenLastCalledWith(1, '400'); // the follow-up carried the latest id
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
    expect(userService.updateGmailHistoryId).toHaveBeenCalledWith(2, '250');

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

    expect(userService.updateGmailHistoryId).toHaveBeenCalledWith(1, '300');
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

  const build = (over: { ids?: string[]; fetchMessage?: jest.Mock; classify?: jest.Mock; linked?: any; existing?: any } = {}) => {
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
      setStatus: jest.fn().mockResolvedValue(undefined),
    };
    const suggestedActionsService = { create: jest.fn().mockResolvedValue({}) };
    const service = new GmailProcessingService(
      userService as any, gmailApiService as any, classificationService as any, jobSearchService as any, suggestedActionsService as any,
    );
    for (const level of ['log', 'debug', 'warn', 'error'] as const) {
      jest.spyOn((service as any).logger, level).mockImplementation(() => undefined);
    }
    return { service, userService, gmailApiService, classificationService, jobSearchService, suggestedActionsService };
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

    it('skips a message that fails for its own reasons and carries on, so one bad message cannot block the mailbox', async () => {
      const fetchMessage = jest.fn()
        .mockRejectedValueOnce(http(500))
        .mockResolvedValueOnce(email('m2'));
      const { service, userService, classificationService } = build({ ids: ['m1', 'm2'], fetchMessage });

      await service.processNotification('me@gmail.com', '200');

      expect(classificationService.classify).toHaveBeenCalledTimes(1); // m2
      expect(userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '200');
    });

    it('says plainly in the log when a message is skipped', async () => {
      const { service } = build({ fetchMessage: jest.fn().mockRejectedValue(http(404)) });
      const error = jest.spyOn((service as any).logger, 'error');

      await service.processNotification('me@gmail.com', '200');

      expect(error).toHaveBeenCalledWith(expect.stringMatching(/m1.*skipped/s));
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
      expect(userService.updateGmailHistoryId).toHaveBeenCalledWith(3, '500');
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
