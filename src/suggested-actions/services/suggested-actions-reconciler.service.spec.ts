import { ConflictException, NotFoundException } from '@nestjs/common';
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { EmailIntent } from '../../emails/enums/email.enum';
import { SuggestedActionResolution, SuggestedActionType } from '../enums/suggested-action.enum';
import { SuggestedActionsReconciler } from './suggested-actions-reconciler.service';

const autoCreate = (id: number, companyName: string, threadId = `t${id}`) => ({
  id,
  userId: 3,
  type: SuggestedActionType.AutoCreateApplication,
  suggestedChange: {
    kind: SuggestedActionType.AutoCreateApplication,
    companyName,
    status: ApplicationStatus.AWAITING_RESPONSE,
    intent: EmailIntent.CONFIRMATION,
    threadId,
  },
}) as any;

const statusChange = (id: number) => ({
  id,
  userId: 3,
  type: SuggestedActionType.StatusChange,
  suggestedChange: { kind: SuggestedActionType.StatusChange, jobId: 5 },
}) as any;

describe('SuggestedActionsReconciler.dropSatisfied', () => {
  let jobSearchService: { adoptExisting: jest.Mock };
  let suggestedActions: { markResolved: jest.Mock };
  let reconciler: SuggestedActionsReconciler;

  beforeEach(() => {
    jobSearchService = { adoptExisting: jest.fn().mockResolvedValue(null) };
    suggestedActions = { markResolved: jest.fn().mockResolvedValue(undefined) };
    reconciler = new SuggestedActionsReconciler(jobSearchService as any, suggestedActions as any);
  });

  it('drops and resolves a suggested action to add an application the user has already added', async () => {
    jobSearchService.adoptExisting.mockResolvedValue({ jobId: 7 });
    const stale = autoCreate(1, 'acme');

    await expect(reconciler.dropSatisfied(3, [stale])).resolves.toEqual([]);

    expect(jobSearchService.adoptExisting).toHaveBeenCalledWith(3, 'acme', 't1');
    expect(suggestedActions.markResolved).toHaveBeenCalledWith(1, SuggestedActionResolution.ACCEPTED);
  });

  it('keeps a suggested action when the user has no such application yet', async () => {
    const open = autoCreate(1, 'acme');

    await expect(reconciler.dropSatisfied(3, [open])).resolves.toEqual([open]);

    expect(suggestedActions.markResolved).not.toHaveBeenCalled();
  });

  it('leaves every other kind of suggested action alone, without looking anything up', async () => {
    const other = statusChange(2);

    await expect(reconciler.dropSatisfied(3, [other])).resolves.toEqual([other]);

    expect(jobSearchService.adoptExisting).not.toHaveBeenCalled();
  });

  it('does not match on a very short company stub, which would match unrelated applications', async () => {
    const short = autoCreate(1, 'ai');

    await expect(reconciler.dropSatisfied(3, [short])).resolves.toEqual([short]);

    expect(jobSearchService.adoptExisting).not.toHaveBeenCalled();
  });

  it.each([
    ['already resolved by a concurrent request', new ConflictException('already accepted')],
    ['deleted meanwhile', new NotFoundException()],
  ])('still drops the suggested action when it was %s', async (_label, error) => {
    jobSearchService.adoptExisting.mockResolvedValue({ jobId: 7 });
    suggestedActions.markResolved.mockRejectedValue(error);

    await expect(reconciler.dropSatisfied(3, [autoCreate(1, 'acme')])).resolves.toEqual([]);
  });

  it('surfaces an unexpected failure instead of hiding it', async () => {
    jobSearchService.adoptExisting.mockResolvedValue({ jobId: 7 });
    suggestedActions.markResolved.mockRejectedValue(new Error('connection lost'));

    await expect(reconciler.dropSatisfied(3, [autoCreate(1, 'acme')])).rejects.toThrow('connection lost');
  });
});
