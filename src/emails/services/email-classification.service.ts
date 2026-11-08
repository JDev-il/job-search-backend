import { Injectable, Logger } from '@nestjs/common';
import { isRateLimited } from '../../common/resilience';
import { HelperService } from '../../services/helper.service';
import { EMAIL_SIGNAL_RULES } from '../constants/email-signal-rules.ts';
import { EmailIntent, RuleField } from '../enums/email.enum';
import {
  ClassifyOptions,
  EmailClassificationResult,
  EmailSignalRule,
  EscalationOutcome,
  EscalationReason,
  IntentSignalRule,
  ISignalRule,
  LLMClassificationResult,
  NormalizedEmail,
  ParsedEmail,
  RuleClassificationResult,
} from '../interfaces/email.interface';
import { EmailIntentMapper } from '../mapper/email-intent.mapper';
import { EmailLLMClassificationService } from './email-llm-classification.service';
import { EmailNormalizerService } from './email-normalize.service';

/** Agreement (the winner's share of the weight) below which the rules call a mail contested. */
export const EMAIL_CLASSIFICATION_LLM_THRESHOLD = 0.7;
/** Summed weight the winning intent needs before the rules may settle a mail on their own. */
export const EMAIL_CLASSIFICATION_MIN_EVIDENCE = 5;
/** Below this the model's own confidence is too low to act on its answer. */
export const EMAIL_CLASSIFICATION_LLM_ACCEPT_CONFIDENCE = 0.7;

@Injectable()
export class EmailClassificationService {
  private readonly logger = new Logger(EmailClassificationService.name);

  constructor(
    private readonly normalizerService: EmailNormalizerService,
    private readonly llmService: EmailLLMClassificationService,
    private readonly mapper: EmailIntentMapper,
    private readonly helperService: HelperService
  ) { }

  public async classify(email: ParsedEmail, options: ClassifyOptions = {}): Promise<EmailClassificationResult> {
    const normalized = this.normalizerService.emailNormalizer(email);
    const ruleResult = this.runRules(normalized);
    const reason = this.escalationReason(ruleResult);

    if (!reason) {
      const result: EmailClassificationResult = {
        ...ruleResult,
        suggestedStatus: this.mapper.toApplicationStatus(ruleResult.intent),
      };
      this.logger.debug(
        `[Result] source = ${result.source}, intent = ${result.intent}, ` +
        `confidence = ${result.confidence.toFixed(3)}, suggestedStatus = "${result.suggestedStatus}"`,
      );
      return result;
    }

    // Escalation scope: the one place mail content can leave the server, so it has a guard on each side.
    if (!this.modelMayRead(reason, options)) {
      this.logDecision(reason, 'held', ruleResult);
      // A subject that names the application is evidence worth showing the user; weak body text is not.
      return reason === 'subject-only'
        ? this.reviewOnly(ruleResult, reason, 'held')
        : this.noAction(ruleResult, reason, 'held');
    }
    return this.askModel(normalized, ruleResult, reason);
  }

  // Email Rule engine
  private runRules(email: NormalizedEmail): RuleClassificationResult {
    const matchedRules: EmailSignalRule[] = [];
    const scores: IntentSignalRule = this.helperService.getEmailScores();

    for (const rule of EMAIL_SIGNAL_RULES) {
      const text = this.helperService.getFieldText(email, rule.field);
      if (text.includes(rule.phrase)) {
        scores[rule.intent] += rule.weight;
        matchedRules.push(rule);
      }
    }

    const { intent, confidence } = this.resolveRule(scores);
    return { intent, confidence, matchedRules, source: 'rules' };
  }

  /**
   * Why the rules cannot settle this mail themselves, or null when they can.
   * Three different questions, asked in order: is there any signal, is one
   * intent clearly ahead (agreement), and is there enough of it (evidence).
   */
  private escalationReason(result: RuleClassificationResult): EscalationReason | null {
    if (result.matchedRules.length === 0) return 'no-signal';
    if (result.confidence < EMAIL_CLASSIFICATION_LLM_THRESHOLD) return 'competing-signals';
    if (this.winningEvidence(result) < EMAIL_CLASSIFICATION_MIN_EVIDENCE) return 'low-evidence';
    // Subject-only evidence is insufficient: rejection emails reuse confirmation subjects.
    if (result.matchedRules.every((r) => r.field === RuleField.SUBJECT)) return 'subject-only';
    return null;
  }

  /** Summed weight behind the intent the rules picked. */
  private winningEvidence(result: RuleClassificationResult): number {
    return result.matchedRules
      .filter((r) => r.intent === result.intent)
      .reduce((sum, r) => sum + r.weight, 0);
  }

  /** Guard before the model: may this mail's content leave the server? */
  private modelMayRead(reason: EscalationReason, options: ClassifyOptions): boolean {
    switch (reason) {
      case 'no-signal':
        // Only the caller can say whether silence from the rules is worth a model call.
        return options.llmWithoutRuleMatch !== false;
      case 'low-evidence':
      case 'subject-only':
        return options.llmForWeakEvidence !== false;
      case 'competing-signals':
        return true;
    }
  }

  private async askModel(
    normalized: NormalizedEmail,
    ruleResult: RuleClassificationResult,
    reason: EscalationReason,
  ): Promise<EmailClassificationResult> {
    let llmResult: LLMClassificationResult;
    try {
      llmResult = await this.llmService.classify(normalized, ruleResult);
    } catch (err) {
      // A rate limit is ours and temporary: the caller stops its batch and keeps its place.
      if (isRateLimited(err)) throw err;
      // Message only: the error's request config carries the mail.
      this.logger.warn(`[LLM] call failed (${(err as Error)?.message ?? 'unknown error'}), reason = ${reason}`);
      this.logDecision(reason, 'model-failed', ruleResult);
      // The model told us nothing, so keep what the rules found for the user to review.
      return reason === 'no-signal'
        ? this.noAction(ruleResult, reason, 'model-failed')
        : this.reviewOnly(ruleResult, reason, 'model-failed');
    }

    this.logger.debug(
      `[LLM] intent = ${llmResult.intent}, confidence = ${llmResult.confidence.toFixed(3)}, ` +
      `suggestedStatus = "${llmResult.suggestedStatus}", reasoning = "${llmResult.reasoning}"`,
    );

    // Guard after the model: an answer it is not sure of is not acted on.
    if (llmResult.confidence < EMAIL_CLASSIFICATION_LLM_ACCEPT_CONFIDENCE) {
      this.logDecision(reason, 'model-declined', ruleResult);
      return { ...llmResult, suggestedStatus: undefined, escalation: { reason, outcome: 'model-declined' } };
    }

    const statusIsValid = llmResult.suggestedStatus
      && this.mapper.isValidForIntent(llmResult.intent, llmResult.suggestedStatus);
    const validatedStatus = statusIsValid
      ? llmResult.suggestedStatus
      : this.mapper.toApplicationStatus(llmResult.intent);

    this.logDecision(reason, 'model-answered', ruleResult);
    return {
      ...llmResult,
      suggestedStatus: validatedStatus,
      escalation: { reason, outcome: 'model-answered' },
    };
  }

  /** The rules' own verdict, to be suggested to the user and never applied on its own. */
  private reviewOnly(
    ruleResult: RuleClassificationResult,
    reason: EscalationReason,
    outcome: EscalationOutcome,
  ): EmailClassificationResult {
    return {
      ...ruleResult,
      suggestedStatus: this.mapper.toApplicationStatus(ruleResult.intent),
      reviewOnly: true,
      escalation: { reason, outcome },
    };
  }

  /** Nothing to suggest: no status, so routing does not run. */
  private noAction(
    ruleResult: RuleClassificationResult,
    reason: EscalationReason,
    outcome: EscalationOutcome,
  ): EmailClassificationResult {
    return { ...ruleResult, suggestedStatus: undefined, escalation: { reason, outcome } };
  }

  // Numbers and labels only: the mail itself never goes into a log line.
  private logDecision(reason: EscalationReason, outcome: EscalationOutcome, rule: RuleClassificationResult): void {
    this.logger.debug(
      `[Decision] reason = ${reason}, outcome = ${outcome}, ruleIntent = ${rule.intent}, ` +
      `agreement = ${rule.confidence.toFixed(2)}, evidence = ${this.winningEvidence(rule)}, ` +
      `rulesMatched = ${rule.matchedRules.length}`,
    );
  }

  private resolveRule(scores: IntentSignalRule): ISignalRule {
    const sorted = Object.entries(scores).sort((a, b) => b[1] - a[1]);
    const [topIntent, topScore] = sorted[0] as [EmailIntent, number];
    const [, secondScore] = (sorted[1] as [EmailIntent, number] | undefined) ?? [EmailIntent.UNKNOWN, 0];
    const confidence = topScore === 0 ? 0 : topScore / (topScore + secondScore);
    return {
      intent: topScore > 0 ? topIntent : EmailIntent.UNKNOWN,
      confidence,
    };
  }
}
