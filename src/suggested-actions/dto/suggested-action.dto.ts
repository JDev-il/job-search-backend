import { IsInt, IsOptional, Min } from 'class-validator';
import { SuggestedActionResolution, SuggestedActionType } from '../enums/suggested-action.enum';
import {
  SuggestedActionEvidence,
  SuggestedChange,
} from '../interfaces/suggested-action.interface';

export class AcceptSuggestedActionDto {
  /** Required for LINK_THREAD_TO_APPLICATION — the candidate jobId the user picked. */
  @IsInt()
  @IsOptional()
  @Min(1)
  jobId?: number;
}

export class SuggestedActionResponseDto {
  id: number;
  type: SuggestedActionType;
  question: string;
  jobId: number | null;
  evidence: SuggestedActionEvidence;
  /** Wire name: the client reads `proposedChange`. The entity property is `suggestedChange`. */
  proposedChange: SuggestedChange;
  resolution: SuggestedActionResolution;
  createdAt: Date;
  resolvedAt: Date | null;
}
