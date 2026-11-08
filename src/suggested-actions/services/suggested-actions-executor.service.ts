import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  ApplicationStatus,
  TERMINAL_STATUSES,
} from '../../applications/enums/application-status.enum';
import { EmailIntentMapper } from '../../emails/mapper/email-intent.mapper';
import { JobSearchService } from '../../job-search/job-search.service';
import { AcceptSuggestedActionDto } from '../dto/suggested-action.dto';
import { SuggestedActionEntity } from '../entities/suggested-action.entity';
import { SuggestedActionType } from '../enums/suggested-action.enum';
import { AutoCreateApplicationSuggested, LinkThreadToApplicationSuggested } from '../interfaces/suggested-action.interface';

@Injectable()
export class SuggestedActionsExecutor {
  private readonly logger = new Logger(SuggestedActionsExecutor.name);

  constructor(
    private readonly jobSearchService: JobSearchService,
    private readonly intentMapper: EmailIntentMapper,
  ) { }

  /**
   * Routes an accepted SuggestedAction to the right mutation. Re-validates
   * isValidForIntent defensively in case the enum changed between creation
   * and acceptance, and rejects status changes against TERMINAL_STATUSES.
   */
  async execute(action: SuggestedActionEntity, body: AcceptSuggestedActionDto): Promise<void> {
    switch (action.type) {
      case SuggestedActionType.StatusChange:
        return this.executeStatusChange(action);
      case SuggestedActionType.AutoCreateApplication:
        return this.executeAutoCreate(action);
      case SuggestedActionType.LinkThreadToApplication:
        return this.executeLinkThread(action, body);
      case SuggestedActionType.DraftFollowUp:
        // Out of scope.
        this.logger.warn(`DRAFT_FOLLOW_UP execution not implemented (action=${action.id})`);
        return;
    }
  }

  private async executeStatusChange(action: SuggestedActionEntity): Promise<void> {
    if (action.suggestedChange.kind !== SuggestedActionType.StatusChange) {
      throw new BadRequestException('proposedChange does not match action type');
    }
    const { jobId, toStatus, intent } = action.suggestedChange;
    if (!this.intentMapper.isValidForIntent(intent, toStatus)) {
      throw new BadRequestException(
        `Status ${toStatus} is no longer valid for intent ${intent}`,
      );
    }
    const target = await this.jobSearchService.findById(action.userId, jobId);
    if (!target) {
      throw new NotFoundException(`Application ${jobId} not found`);
    }
    if (TERMINAL_STATUSES.has(target.status as ApplicationStatus)) {
      throw new ConflictException(
        'This application is already in a closed state — reopen it manually if needed.',
      );
    }
    await this.jobSearchService.setStatus(action.userId, jobId, toStatus);
  }

  private async executeAutoCreate(action: SuggestedActionEntity): Promise<void> {
    if (action.suggestedChange.kind !== SuggestedActionType.AutoCreateApplication) {
      throw new BadRequestException('proposedChange does not match action type');
    }
    const { companyName, status, intent, threadId } = action.suggestedChange as AutoCreateApplicationSuggested;
    if (!this.intentMapper.isValidForIntent(intent, status)) {
      throw new BadRequestException(
        `Status ${status} is no longer valid for intent ${intent}`,
      );
    }
    // The confirmation email usually lands before the user logs the
    // application, so they may have added it by hand since this was suggested.
    // Never create a second row for it; just link the thread to theirs.
    const existing = await this.jobSearchService.adoptExisting(action.userId, companyName, threadId);
    if (existing) {
      this.logger.log(
        `AUTO_CREATE ${action.id}: user ${action.userId} already has "${existing.companyName}" — linked instead of creating`,
      );
      return;
    }
    await this.jobSearchService.createAutoApplication(
      action.userId,
      companyName,
      status,
      threadId,
    );
  }

  private async executeLinkThread(
    action: SuggestedActionEntity,
    body: AcceptSuggestedActionDto,
  ): Promise<void> {
    if (action.suggestedChange.kind !== SuggestedActionType.LinkThreadToApplication) {
      throw new BadRequestException('proposedChange does not match action type');
    }
    const { jobId } = body;
    if (!jobId) {
      throw new BadRequestException('jobId is required when accepting LINK_THREAD_TO_APPLICATION');
    }
    const candidates = action.evidence.candidates ?? [];
    if (!candidates.some(c => c.jobId === jobId)) {
      throw new BadRequestException('Selected jobId is not among the candidate set');
    }
    const target = await this.jobSearchService.findById(action.userId, jobId);
    if (!target) {
      throw new NotFoundException(`Application ${jobId} not found`);
    }
    const { threadId, toStatus, intent } = action.suggestedChange as LinkThreadToApplicationSuggested;
    if (toStatus) {
      if (!this.intentMapper.isValidForIntent(intent, toStatus)) {
        throw new BadRequestException(
          `Status ${toStatus} is no longer valid for intent ${intent}`,
        );
      }
      if (TERMINAL_STATUSES.has(target.status as ApplicationStatus)) {
        throw new ConflictException(
          'This application is already in a closed state — reopen it manually if needed.',
        );
      }
    }
    await this.jobSearchService.setThreadId(action.userId, jobId, threadId);
    if (toStatus) {
      await this.jobSearchService.setStatus(action.userId, jobId, toStatus);
    }
  }
}
