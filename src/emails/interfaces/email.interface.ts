import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { EmailIntent, RuleField, RuleStrength } from '../enums/email.enum';

// Scoring map used internally by the rule engine
export type IntentSignalRule = Record<EmailIntent, number>;
export type TIntentToStatus = Record<EmailIntent, ApplicationStatus>;
export type EmailIntentSource = 'rules' | 'llm' | 'cache';

/** Why the rule engine did not settle a mail on its own. */
export type EscalationReason = 'no-signal' | 'low-evidence' | 'competing-signals' | 'subject-only';

/** What became of a mail the rule engine did not settle. */
export type EscalationOutcome = 'held' | 'model-answered' | 'model-declined' | 'model-failed';

// Email data shapes
export interface ParsedEmail {
  messageId?: string;
  threadId?: string;
  subject: string;
  bodyText: string;
  snippet?: string;
  sender: string;
  senderDisplayName?: string;
  senderDomain?: string;
}

export interface NormalizedEmail extends ParsedEmail {
  bodyCleaned: string;
}

// Rule definitions
export interface EmailSignalRule {
  phrase: string;
  intent: EmailIntent;
  field: RuleField;
  weight: number;
  strength?: RuleStrength;
  caseSensitive?: boolean;
}

export interface ISignalRule {
  intent: EmailIntent;
  confidence: number;
}
export interface IRoleType {
  role: 'system' | 'user';
  content: string;
}

// Classification result contracts
export interface RuleClassificationResult {
  intent: EmailIntent;
  confidence: number;
  matchedRules: EmailSignalRule[];
  source: Exclude<EmailIntentSource, 'llm' | 'cache'>;
}

export interface LLMClassificationResult {
  intent: EmailIntent;
  confidence: number;
  suggestedStatus?: ApplicationStatus;
  reasoning?: string;
  source: Exclude<EmailIntentSource, 'rules' | 'cache'>;
}

export interface LLMRawEmailResponse {
  intent: string;
  confidence: number;
  suggestedStatus?: string;
  reasoning?: string;
}

/** Unified result returned by the full classification pipeline */
export interface EmailClassificationResult {
  intent: EmailIntent;
  confidence: number;
  suggestedStatus?: ApplicationStatus;
  matchedRules?: EmailSignalRule[];
  reasoning?: string;
  source: EmailIntentSource;
  /** Present when the rules did not settle the mail: why, and what became of it. */
  escalation?: { reason: EscalationReason; outcome: EscalationOutcome };
  /** The answer may be suggested to the user but never applied on its own. */
  reviewOnly?: boolean;
}


export interface ClassifyOptions {
  /**
   * May the LLM read a mail in which the rule engine found nothing at all?
   * Defaults to true (the manual /classify endpoint relies on it). A caller
   * that reads a whole mailbox passes false for senders it has no reason to
   * trust, so noise (security alerts, receipts, newsletters) never leaves
   * the server. Mail the rules matched but could not settle is unaffected.
   */
  llmWithoutRuleMatch?: boolean;
  /**
   * May the LLM read a mail the rules matched only weakly (less evidence than
   * EMAIL_CLASSIFICATION_MIN_EVIDENCE) or only by its subject? Defaults to true.
   * Contested mail (competing signals) always may be read: that is real ambiguity.
   * When false, weak-evidence mail is dropped and subject-only mail is kept as a
   * review-only suggested action, so neither leaves the server.
   */
  llmForWeakEvidence?: boolean;
}

// Cache entry
export interface EmailClassificationCacheEntry {
  fingerprint: string;
  subjectFingerprint?: string;
  createdAt: Date;
  updatedAt: Date;
  intent: EmailIntent;
  confidence: number;
  source: Exclude<EmailIntentSource, 'cache'>;
  matchedRulePhrases?: string[];
  verifiedByUser?: boolean;
}