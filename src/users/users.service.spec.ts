import { UserService } from './users.service';

describe('UserService.clearGmailTokensIfRefreshToken', () => {
  let repo: { update: jest.Mock };
  let service: UserService;

  beforeEach(() => {
    repo = { update: jest.fn() };
    service = new UserService(repo as any);
  });

  it('only matches the row while it still holds the refresh token that failed', async () => {
    repo.update.mockResolvedValue({ affected: 1 });

    await expect(service.clearGmailTokensIfRefreshToken(3, 'refresh-1')).resolves.toBe(true);

    expect(repo.update).toHaveBeenCalledWith(
      { userId: 3, gmailRefreshToken: 'refresh-1' },
      expect.any(Object),
    );
  });

  it('reports false (and so changes nothing) when the user already reconnected with a newer token', async () => {
    repo.update.mockResolvedValue({ affected: 0 });

    await expect(service.clearGmailTokensIfRefreshToken(3, 'refresh-1')).resolves.toBe(false);
  });

  it('clears the tokens, keeps the address, and touches nothing that belongs to the login', async () => {
    repo.update.mockResolvedValue({ affected: 1 });

    await service.clearGmailTokensIfRefreshToken(3, 'refresh-1');

    expect(repo.update.mock.calls[0][1]).toEqual({
      gmailAccessToken: null,
      gmailRefreshToken: null,
      gmailTokenExpiry: null,
      gmailHistoryId: null,
    });
  });
});

describe('UserService.saveGmailWatchData', () => {
  let repo: { update: jest.Mock };
  let service: UserService;

  beforeEach(() => {
    repo = { update: jest.fn().mockResolvedValue({ affected: 1 }) };
    service = new UserService(repo as any);
  });

  it('never writes the address, so a late renewal cannot overwrite a newer connection', async () => {
    await service.saveGmailWatchData(3, '555', 'old@gmail.com');

    expect(repo.update).toHaveBeenCalledTimes(1);
    expect(repo.update.mock.calls[0][0]).toMatchObject({ userId: 3, gmailEmail: 'old@gmail.com' });
    expect(repo.update.mock.calls[0][1]).toEqual({ gmailHistoryId: '555' });
  });

  it('seeds the history cursor only while none is stored, so re-registering the watch cannot skip unprocessed mail', async () => {
    await service.saveGmailWatchData(3, '555', 'me@gmail.com');

    const cursorWrite = repo.update.mock.calls.find(([, values]) => 'gmailHistoryId' in values);
    expect(cursorWrite).toBeDefined();
    const [criteria, values] = cursorWrite;
    expect(values).toEqual({ gmailHistoryId: '555' });
    // The criteria must pin "no cursor yet" (IsNull), not just the user id,
    // otherwise an existing cursor would be overwritten.
    expect(criteria.userId).toBe(3);
    expect(criteria.gmailHistoryId).toBeDefined();
    expect(criteria.gmailHistoryId._type).toBe('isNull');
  });
});

describe('UserService.updateGmailHistoryId', () => {
  const builder = () => {
    const calls: Record<string, unknown[][]> = {};
    const record = (name: string, ret: unknown = undefined) => (...args: unknown[]) => { (calls[name] ??= []).push(args); return ret ?? qb; };
    const qb: any = {
      update: record('update'), set: record('set'), where: record('where'), andWhere: record('andWhere'),
      execute: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    return { qb, calls };
  };
  let repo: { createQueryBuilder: jest.Mock };
  let service: UserService;
  let calls: Record<string, unknown[][]>;

  beforeEach(() => {
    const b = builder();
    calls = b.calls;
    repo = { createQueryBuilder: jest.fn().mockReturnValue(b.qb) };
    service = new UserService(repo as any);
  });

  it('writes the cursor only where the stored one is empty or lower, decided in the same statement as the write', async () => {
    await service.updateGmailHistoryId(3, '300', 'me@gmail.com');

    expect(calls.set[0][0]).toEqual({ gmailHistoryId: '300' });
    expect(calls.where[0]).toEqual(['user_id = :userId', { userId: 3 }]);
    const [condition, params] = calls.andWhere[0] as [string, Record<string, unknown>];
    expect(condition).toContain('gmail_history_id IS NULL');
    expect(condition).toContain('CAST(gmail_history_id AS NUMERIC) < CAST(:historyId AS NUMERIC)');
    expect(params).toEqual({ historyId: '300' });
  });

  it('compares the ids as numbers, not as text (a text comparison puts "99" after "100")', async () => {
    await service.updateGmailHistoryId(3, '99', 'me@gmail.com');

    expect((calls.andWhere[0][0] as string)).toContain('AS NUMERIC');
  });

  it('replaces a stored cursor that is not a number instead of comparing it (the cast would throw and wedge the cursor)', async () => {
    await service.updateGmailHistoryId(3, '300', 'me@gmail.com');

    const condition = calls.andWhere[0][0] as string;
    expect(condition).toContain("gmail_history_id ~ '^[0-9]+$'");
    expect(condition).toContain('ELSE TRUE');
  });

  it('moves the cursor only while the row still holds the mailbox it was read from', async () => {
    await service.updateGmailHistoryId(3, '300', 'me@gmail.com');

    expect(calls.andWhere[1]).toEqual(['gmail_email = :gmailEmail', { gmailEmail: 'me@gmail.com' }]);
  });

  it.each(['', 'abc', '12 34', '-5', '1.5'])('refuses to store %p, which is not a Gmail history id', async (bad) => {
    await expect(service.updateGmailHistoryId(3, bad, 'me@gmail.com')).rejects.toThrow(/numeric/);

    expect(repo.createQueryBuilder).not.toHaveBeenCalled();
  });
});

describe('UserService mailbox safety', () => {
  const repo = () => ({ update: jest.fn().mockResolvedValue({ affected: 1 }), findOne: jest.fn() });

  it('routes mail only to a row that still holds a grant', async () => {
    const r = repo();
    await new UserService(r as any).findByGmailEmail('me@gmail.com');

    const { where } = r.findOne.mock.calls[0][0];
    expect(where.gmailEmail).toBe('me@gmail.com');
    expect(where.gmailRefreshToken._type).toBe('not');
  });

  it('replaces mailbox, tokens and cursor in one write', async () => {
    const r = repo();
    r.findOne.mockResolvedValue({ gmailEmail: 'old@gmail.com' });
    await new UserService(r as any).saveGmailTokens(3, 'a', 'r', new Date(), 'new@gmail.com', '700');

    expect(r.update.mock.calls[0][1]).toMatchObject({ gmailEmail: 'new@gmail.com', gmailRefreshToken: 'r', gmailHistoryId: '700' });
  });

  it('keeps the cursor of the same mailbox and only seeds an empty one', async () => {
    const r = repo();
    r.findOne.mockResolvedValue({ gmailEmail: 'ME@gmail.com' });
    await new UserService(r as any).saveGmailTokens(3, 'a', 'r', new Date(), 'me@gmail.com', '700');

    expect(r.update.mock.calls[0][1]).not.toHaveProperty('gmailHistoryId');
    expect(r.update.mock.calls[1][0].gmailHistoryId._type).toBe('isNull');
  });
});
