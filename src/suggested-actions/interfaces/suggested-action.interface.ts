import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { EmailIntent } from '../../emails/enums/email.enum';
import { EmailIntentSource } from '../../emails/interfaces/email.interface';
import { SuggestedActionType } from '../enums/suggested-action.enum';



export interface CreateSuggestedActionInput {
  userId: number;
  jobId?: number | null;
  type: SuggestedActionType;
  evidence: SuggestedActionEvidence;
  suggestedChange: SuggestedChange;
  question: string;
  gmailMessageId: string;
}

/**
 * Evidence stored on a SuggestedAction. Holds ids and a short snippet only —
 * never raw email bodies.
 */
export interface SuggestedActionEvidence {
  gmailMessageId: string;
  gmailThreadId?: string;
  senderDomain?: string;
  senderDisplayName?: string;
  subject?: string;
  snippet?: string;
  classification: {
    intent: EmailIntent;
    confidence: number;
    source: EmailIntentSource;
    reasoning?: string;
  };
  /** Top candidate applications for LINK_THREAD_TO_APPLICATION. */
  candidates?: SuggestedActionCandidate[];
  /** Company name extracted from sender (non-ATS) or display name (ATS). */
  extractedCompanyName?: string;
  /** True when sender domain belongs to a known ATS platform. */
  isAtsDomain?: boolean;
}

export interface SuggestedActionCandidate {
  jobId: number;
  companyName: string;
  status: string;
  applicationDate: Date | string;
}

/**
 * The mutation that will be performed if the user accepts. Type-discriminated
 * by the parent SuggestedActionType.
 */
export type SuggestedChange =
  | StatusChangeSuggested
  | AutoCreateApplicationSuggested
  | LinkThreadToApplicationSuggested
  | DraftFollowUpSuggested;

export interface StatusChangeSuggested {
  kind: SuggestedActionType.StatusChange;
  jobId: number;
  fromStatus: string;
  toStatus: ApplicationStatus;
  intent: EmailIntent;
}

export interface AutoCreateApplicationSuggested {
  kind: SuggestedActionType.AutoCreateApplication;
  companyName: string;
  status: ApplicationStatus;
  intent: EmailIntent;
  threadId?: string;
}

export interface LinkThreadToApplicationSuggested {
  kind: SuggestedActionType.LinkThreadToApplication;
  threadId: string;
  /**
   * On accept, the user picks one of evidence.candidates. The chosen jobId is
   * supplied at accept-time, not at creation-time.
   */
  intent: EmailIntent;
  /** Status update to apply to the chosen job, if validated. */
  toStatus?: ApplicationStatus;
}

export interface DraftFollowUpSuggested {
  kind: SuggestedActionType.DraftFollowUp;
  jobId?: number;
}
