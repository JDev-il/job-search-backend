import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { JobSearchService } from '../../job-search/job-search.service';
import { SuggestedActionEntity } from '../entities/suggested-action.entity';
import { SuggestedActionResolution, SuggestedActionType } from '../enums/suggested-action.enum';
import { AutoCreateApplicationSuggested } from '../interfaces/suggested-action.interface';
import { SuggestedActionsService } from './suggested-actions.service';

/** Below this a company stub ("ai", "go") would match unrelated applications. */
const MIN_COMPANY_STUB_LENGTH = 3;

/**
 * Keeps the suggested actions a user sees in step with what they have done by hand.
 *
 * "Add an application for Acme?" is queued when a confirmation email arrives
 * and there is no application yet. If the user then adds Acme themselves, the
 * suggested action is moot. This runs when the user reads their suggested actions, so their own
 * action is the trigger: it needs no stored flag, no timer, and no hook from
 * the application endpoints (which would make the job-search and suggested-actions
 * modules depend on each other).
 */
@Injectable()
export class SuggestedActionsReconciler {
  private readonly logger = new Logger(SuggestedActionsReconciler.name);

  constructor(
    private readonly jobSearchService: JobSearchService,
    private readonly suggestedActions: SuggestedActionsService,
  ) { }

  /** Returns the actions that are still worth showing; resolves the ones the user already did. */
  async dropSatisfied(userId: number, actions: SuggestedActionEntity[]): Promise<SuggestedActionEntity[]> {
    const open: SuggestedActionEntity[] = [];
    for (const action of actions) {
      if (!(await this.resolveIfSatisfied(userId, action))) open.push(action);
    }
    return open;
  }

  private async resolveIfSatisfied(userId: number, action: SuggestedActionEntity): Promise<boolean> {
    if (action.suggestedChange.kind !== SuggestedActionType.AutoCreateApplication) return false;
    const { companyName, threadId } = action.suggestedChange as AutoCreateApplicationSuggested;
    if (!companyName || companyName.length < MIN_COMPANY_STUB_LENGTH) return false;

    const existing = await this.jobSearchService.adoptExisting(userId, companyName, threadId);
    if (!existing) return false;

    try {
      // There is no "superseded" resolution (adding one is a Postgres enum
      // migration). ACCEPTED is the closest truth: the application it suggested
      // now exists.
      await this.suggestedActions.markResolved(action.id, SuggestedActionResolution.ACCEPTED);
      this.logger.log(`Suggested action ${action.id} resolved: user ${userId} already has "${existing.companyName}"`);
    } catch (err) {
      // A concurrent read already resolved it, or it was removed meanwhile.
      if (!(err instanceof ConflictException || err instanceof NotFoundException)) throw err;
    }
    return true;
  }
}
