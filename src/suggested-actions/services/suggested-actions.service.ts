import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { QueryFailedError, Repository } from 'typeorm';
import { SuggestedActionEntity } from '../entities/suggested-action.entity';
import { SuggestedActionResolution } from '../enums/suggested-action.enum';
import { CreateSuggestedActionInput } from '../interfaces/suggested-action.interface';

@Injectable()
export class SuggestedActionsService {
  private readonly logger = new Logger(SuggestedActionsService.name);

  constructor(
    @InjectRepository(SuggestedActionEntity)
    private readonly repo: Repository<SuggestedActionEntity>,
  ) { }

  async create(input: CreateSuggestedActionInput): Promise<SuggestedActionEntity | null> {
    const entity = this.repo.create({
      userId: input.userId,
      jobId: input.jobId ?? null,
      type: input.type,
      evidence: input.evidence,
      suggestedChange: input.suggestedChange,
      question: input.question,
      gmailMessageId: input.gmailMessageId,
      resolution: SuggestedActionResolution.PENDING,
    });
    try {
      return await this.repo.save(entity);
    } catch (err) {
      if (err instanceof QueryFailedError && /unique|duplicate/i.test(err.message)) {
        this.logger.debug(
          `Skipped duplicate SuggestedAction for user=${input.userId} message=${input.gmailMessageId}`,
        );
        return null;
      }
      throw err;
    }
  }

  async listPendingForUser(userId: number): Promise<SuggestedActionEntity[]> {
    return this.repo.find({
      where: { userId, resolution: SuggestedActionResolution.PENDING },
      order: { createdAt: 'DESC' },
    });
  }

  async getOwned(userId: number, id: number): Promise<SuggestedActionEntity> {
    const action = await this.repo.findOne({ where: { id, userId } });
    if (!action) {
      throw new NotFoundException('Pending action not found');
    }
    return action;
  }

  async markResolved(
    id: number,
    resolution: SuggestedActionResolution,
  ): Promise<SuggestedActionEntity> {
    const action = await this.repo.findOne({ where: { id } });
    if (!action) throw new NotFoundException('Pending action not found');
    if (action.resolution !== SuggestedActionResolution.PENDING) {
      throw new ConflictException(`Pending action already ${action.resolution}`);
    }
    action.resolution = resolution;
    action.resolvedAt = new Date();
    return this.repo.save(action);
  }
}
