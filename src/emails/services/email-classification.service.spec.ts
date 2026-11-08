import { HttpService } from '@nestjs/axios';
import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
// This file is written entirely against Jest's own API (jest.fn(),
// jest.Mocked<>, jest.spyOn — all used below), which Jest already injects
// as globals. The import below pulled describe/it/beforeEach from Node's
// built-in test runner instead, shadowing Jest's globals with an
// incompatible implementation and breaking the whole suite under `npm test`.
import { ApplicationStatus } from '../../applications/enums/application-status.enum';
import { HelperService } from '../../services/helper.service';
import { EmailIntent } from '../enums/email.enum';
import { LLMClassificationResult } from '../interfaces/email.interface';
import { EmailIntentMapper } from '../mapper/email-intent.mapper';
import {
  EMAIL_CLASSIFICATION_LLM_ACCEPT_CONFIDENCE,
  EMAIL_CLASSIFICATION_LLM_THRESHOLD,
  EmailClassificationService,
} from './email-classification.service';
import { EmailLLMClassificationService } from './email-llm-classification.service';
import { EmailNormalizerService } from './email-normalize.service';

// ---------------------------------------------------------------------------
// Test matrix, real-like email samples
// Each case documents expected rule scores so the intent is transparent.
// ---------------------------------------------------------------------------

const SAMPLES = {
  /**
   * Strong confirmation
   * Subject matches: "application received" (SUBJECT, CONFIRMATION, w=6)
   * Body matches:    "we have received your application" (BODY, w=3)
   *                  "our team will review your application" (BODY, w=2)
   * → CONFIRMATION score=11, all others=0, confidence=1.0 → rules only
   */
  strongConfirmation: {
    subject: 'Application Received',
    bodyText:
      'We have received your application. Our team will review your application and get back to you shortly.',
    sender: 'careers@acme.com',
  },

  /**
   * Strong rejection
   * Body matches: "after careful consideration" (BODY, REJECTION, w=7)
   *               "we will not be moving forward" (BODY, REJECTION, w=9)
   * → REJECTION score=16, confidence=1.0 → rules only
   */
  strongRejection: {
    subject: 'Re: Your Application',
    bodyText:
      'After careful consideration, we will not be moving forward with your application at this time. We wish you the best in your search.',
    sender: 'noreply@bigcorp.com',
  },

  /**
   * Ambiguous, competing signals
   * Body matches: "thank you for your interest in" (BODY, REJECTION, w=3)
   *               "schedule a call"                (BODY, INTERVIEW,  w=5)
   * → REJECTION=3, INTERVIEW=5, confidence=5/8=0.625, below threshold → escalates to LLM
   */
  ambiguousPolite: {
    subject: 'Following up on your application',
    bodyText:
      'Thank you for your interest in our company. We would like to schedule a call to discuss your background further.',
    sender: 'recruiter@startup.io',
  },

  /**
   * Interview invite
   * Body matches: "we would like to schedule an interview" (BODY, INTERVIEW, w=8)
   * → INTERVIEW score=8, confidence=1.0 → rules only
   */
  interviewInvite: {
    subject: 'Interview Invitation – Software Engineer',
    bodyText:
      'We would like to schedule an interview with you for the Software Engineer role. Please let us know your availability this week.',
    sender: 'hr@techco.com',
  },

  /**
   * Assessment request
   * Body matches: "complete the following assignment" (BODY, ASSESSMENT, w=8)
   * → ASSESSMENT score=8, confidence=1.0 → rules only
   */
  assessmentRequest: {
    subject: 'Technical Assessment – Next Steps',
    bodyText:
      'As part of our hiring process, we would like you to complete the following assignment. Please submit your solution within 5 days.',
    sender: 'engineering@corp.com',
  },

  /**
   * Irrelevant noise, no job-related phrases
   * → 0 rules matched → escalates to LLM
   */
  irrelevantNoise: {
    subject: 'Your package has been shipped',
    bodyText:
      'Your order #12345 has been dispatched. Expected delivery: Friday. Track your shipment at the link below.',
    sender: 'noreply@shop.com',
  },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeLlmResult(overrides: Partial<LLMClassificationResult> = {}): LLMClassificationResult {
  return {
    intent: EmailIntent.UNKNOWN,
    confidence: 0.55,
    suggestedStatus: undefined,
    reasoning: 'mocked LLM response',
    source: 'llm',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('EmailClassificationService', () => {
  let service: EmailClassificationService;
  let llmService: jest.Mocked<EmailLLMClassificationService>;

  beforeAll(() => {
    // Silence logger output during tests
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => { });
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => { });
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => { });
  });

  beforeEach(async () => {
    const mockLlm = { classify: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EmailClassificationService,
        EmailNormalizerService,
        EmailIntentMapper,
        HelperService,
        // HelperService depends on HttpService (@nestjs/axios) but none of
        // the methods this suite actually exercises (getEmailScores,
        // getFieldText) use it — a bare stub is enough to satisfy DI.
        { provide: HttpService, useValue: {} },
        { provide: EmailLLMClassificationService, useValue: mockLlm },
      ],
    }).compile();

    service = module.get(EmailClassificationService);
    llmService = module.get(EmailLLMClassificationService);
  });

  // -------------------------------------------------------------------------
  // Sanity check on the exported threshold constant
  // -------------------------------------------------------------------------

  it('exports EMAIL_CLASSIFICATION_LLM_THRESHOLD as a named constant', () => {
    expect(typeof EMAIL_CLASSIFICATION_LLM_THRESHOLD).toBe('number');
    expect(EMAIL_CLASSIFICATION_LLM_THRESHOLD).toBeGreaterThan(0);
    expect(EMAIL_CLASSIFICATION_LLM_THRESHOLD).toBeLessThan(1);
  });

  // -------------------------------------------------------------------------
  // Rule-based path, LLM must NOT be called
  // -------------------------------------------------------------------------

  describe('rule-based classification (no LLM call)', () => {
    it('strong confirmation, source:rules, intent:confirmation, suggestedStatus:Awaiting response', async () => {
      const result = await service.classify(SAMPLES.strongConfirmation);

      expect(result.source).toBe('rules');
      expect(result.intent).toBe(EmailIntent.CONFIRMATION);
      expect(result.confidence).toBeGreaterThanOrEqual(EMAIL_CLASSIFICATION_LLM_THRESHOLD);
      expect(result.suggestedStatus).toBe(ApplicationStatus.AWAITING_RESPONSE);
      expect(result.matchedRules?.length).toBeGreaterThan(0);
      expect(llmService.classify).not.toHaveBeenCalled();
    });

    it('strong rejection, source:rules, intent:rejection, suggestedStatus:Rejected', async () => {
      const result = await service.classify(SAMPLES.strongRejection);

      expect(result.source).toBe('rules');
      expect(result.intent).toBe(EmailIntent.REJECTION);
      expect(result.confidence).toBeGreaterThanOrEqual(EMAIL_CLASSIFICATION_LLM_THRESHOLD);
      expect(result.suggestedStatus).toBe(ApplicationStatus.REJECTED);
      expect(llmService.classify).not.toHaveBeenCalled();
    });

    it('interview invite, source:rules, intent:interview, suggestedStatus:Interview scheduled', async () => {
      const result = await service.classify(SAMPLES.interviewInvite);

      expect(result.source).toBe('rules');
      expect(result.intent).toBe(EmailIntent.INTERVIEW);
      expect(result.confidence).toBeGreaterThanOrEqual(EMAIL_CLASSIFICATION_LLM_THRESHOLD);
      expect(result.suggestedStatus).toBe(ApplicationStatus.INTERVIEW_SCHEDULED);
      expect(llmService.classify).not.toHaveBeenCalled();
    });

    it('assessment request, source:rules, intent:assessment, suggestedStatus:Awaiting interview', async () => {
      const result = await service.classify(SAMPLES.assessmentRequest);

      expect(result.source).toBe('rules');
      expect(result.intent).toBe(EmailIntent.ASSESSMENT);
      expect(result.confidence).toBeGreaterThanOrEqual(EMAIL_CLASSIFICATION_LLM_THRESHOLD);
      expect(result.suggestedStatus).toBe(ApplicationStatus.AWAITING_INTERVIEW);
      expect(llmService.classify).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // LLM escalation path
  // -------------------------------------------------------------------------

  describe('LLM escalation', () => {
    it('ambiguous email with competing signals, escalates to LLM', async () => {
      llmService.classify.mockResolvedValueOnce(
        makeLlmResult({ intent: EmailIntent.INTERVIEW, confidence: 0.8, suggestedStatus: ApplicationStatus.INTERVIEW_SCHEDULED }),
      );

      const result = await service.classify(SAMPLES.ambiguousPolite);

      expect(llmService.classify).toHaveBeenCalledTimes(1);
      expect(result.source).toBe('llm');
      expect(result.intent).toBe(EmailIntent.INTERVIEW);
      expect(result.suggestedStatus).toBe(ApplicationStatus.INTERVIEW_SCHEDULED);
      expect(result.confidence).toBe(0.8);
    });

    it('irrelevant noise with no rule matches, escalates to LLM', async () => {
      llmService.classify.mockResolvedValueOnce(
        makeLlmResult({ intent: EmailIntent.UNKNOWN, confidence: 0.3, suggestedStatus: undefined }),
      );

      const result = await service.classify(SAMPLES.irrelevantNoise);

      expect(llmService.classify).toHaveBeenCalledTimes(1);
      expect(result.source).toBe('llm');
      expect(result.intent).toBe(EmailIntent.UNKNOWN);
      expect(result.suggestedStatus).toBeUndefined();
    });

    describe('when the caller does not allow the LLM for mail without a rule match', () => {
      const held = { llmWithoutRuleMatch: false };

      it('keeps unmatched mail away from the LLM and answers from the rules: unknown, no status', async () => {
        const result = await service.classify(SAMPLES.irrelevantNoise, held);

        expect(llmService.classify).not.toHaveBeenCalled();
        expect(result.source).toBe('rules');
        expect(result.intent).toBe(EmailIntent.UNKNOWN);
        expect(result.suggestedStatus).toBeUndefined();
      });

      it('still escalates a mail the rules matched but could not settle', async () => {
        llmService.classify.mockResolvedValueOnce(makeLlmResult());

        await service.classify(SAMPLES.ambiguousPolite, held);

        expect(llmService.classify).toHaveBeenCalledTimes(1);
      });

      it('still escalates a mail whose only evidence is the subject (an ATS thank-you)', async () => {
        llmService.classify.mockResolvedValueOnce(makeLlmResult());

        await service.classify(
          { subject: 'Thank you for applying to Unframe', bodyText: 'All the best, The Team', sender: 'no-reply@eu.greenhouse-mail.io' },
          held,
        );

        expect(llmService.classify).toHaveBeenCalledTimes(1);
      });

      it('leaves the default alone: without the option unmatched mail still goes to the LLM', async () => {
        llmService.classify.mockResolvedValue(makeLlmResult());

        await service.classify(SAMPLES.irrelevantNoise);
        await service.classify(SAMPLES.irrelevantNoise, { llmWithoutRuleMatch: true });

        expect(llmService.classify).toHaveBeenCalledTimes(2);
      });
    });

    it('passes normalized email and rule result context to LLM', async () => {
      llmService.classify.mockResolvedValueOnce(makeLlmResult());

      await service.classify(SAMPLES.ambiguousPolite);

      const [normalizedArg, ruleResultArg] = llmService.classify.mock.calls[0];
      expect(normalizedArg.subject).toBe('following up on your application');
      expect(ruleResultArg.source).toBe('rules');
      expect(ruleResultArg.matchedRules.length).toBeGreaterThan(0);
      expect(ruleResultArg.confidence).toBeLessThan(EMAIL_CLASSIFICATION_LLM_THRESHOLD);
    });
  });

  // -------------------------------------------------------------------------
  // Escalation scope: what may reach the model, and what is done with its answer
  // -------------------------------------------------------------------------

  describe('escalation guards', () => {
    // One weak phrase (weight 3) and nothing else
    const weakOnly = { subject: 'Hello', bodyText: 'We have received your application.', sender: 'hr@acme.com' };
    // A newsletter line that used to settle as a rejection at confidence 1.0
    const newsletter = { subject: 'Weekly digest', bodyText: 'Thank you for your interest in our weekly digest.', sender: 'news@acme.com' };
    // Two weak phrases of the same intent corroborate each other (3 + 2)
    const corroborated = {
      subject: 'Update',
      bodyText: 'We have received your application. Our team will review your application.',
      sender: 'hr@acme.com',
    };
    // Only the subject says anything
    const subjectOnly = { subject: 'Application received', bodyText: 'A recruiter will be in touch.', sender: 'jobs@acme.com' };
    const heldAll = { llmWithoutRuleMatch: false, llmForWeakEvidence: false };
    const httpError = (status: number) =>
      Object.assign(new Error(`Request failed with status code ${status}`), {
        response: { status },
        config: { data: 'MAIL-CONTENT-THAT-MUST-NOT-BE-LOGGED' },
      });
    const loggedText = () =>
      [Logger.prototype.debug, Logger.prototype.log, Logger.prototype.warn]
        .flatMap((fn) => (fn as unknown as jest.Mock).mock.calls)
        .flat()
        .join(' ');

    describe('what may reach the model', () => {
      it('a single weak phrase no longer settles a mail: it goes to the model as low-evidence', async () => {
        llmService.classify.mockResolvedValueOnce(makeLlmResult({ intent: EmailIntent.UNKNOWN, confidence: 0.9 }));

        const result = await service.classify(newsletter);

        expect(llmService.classify).toHaveBeenCalledTimes(1);
        expect(result.source).toBe('llm');
        expect(result.escalation).toEqual({ reason: 'low-evidence', outcome: 'model-answered' });
      });

      it('two weak phrases of one intent corroborate each other and settle without the model', async () => {
        const result = await service.classify(corroborated);

        expect(llmService.classify).not.toHaveBeenCalled();
        expect(result.source).toBe('rules');
        expect(result.intent).toBe(EmailIntent.CONFIRMATION);
        expect(result.escalation).toBeUndefined();
        expect(result.reviewOnly).toBeUndefined();
      });

      it('weak evidence from a sender the model may not read is dropped: nothing to suggest', async () => {
        const result = await service.classify(newsletter, { llmForWeakEvidence: false });

        expect(llmService.classify).not.toHaveBeenCalled();
        expect(result.source).toBe('rules');
        expect(result.suggestedStatus).toBeUndefined();
        expect(result.reviewOnly).toBeUndefined();
        expect(result.escalation).toEqual({ reason: 'low-evidence', outcome: 'held' });
      });

      it('a subject-only mail from a sender the model may not read stays with the rules, as a review-only suggested action', async () => {
        const result = await service.classify(subjectOnly, { llmForWeakEvidence: false });

        expect(llmService.classify).not.toHaveBeenCalled();
        expect(result.suggestedStatus).toBe(ApplicationStatus.AWAITING_RESPONSE);
        expect(result.reviewOnly).toBe(true);
        expect(result.escalation).toEqual({ reason: 'subject-only', outcome: 'held' });
      });

      it('weak and subject-only mail from a sender the model may read still reaches it', async () => {
        llmService.classify.mockResolvedValue(makeLlmResult({ intent: EmailIntent.CONFIRMATION, confidence: 0.9 }));
        const allowed = { llmWithoutRuleMatch: true, llmForWeakEvidence: true };

        await service.classify(subjectOnly, allowed);
        await service.classify(weakOnly, allowed);

        expect(llmService.classify).toHaveBeenCalledTimes(2);
      });

      it('contested mail reaches the model whoever the sender is', async () => {
        llmService.classify.mockResolvedValueOnce(makeLlmResult());

        await service.classify(SAMPLES.ambiguousPolite, heldAll);

        expect(llmService.classify).toHaveBeenCalledTimes(1);
      });

      it('without options (the manual /classify endpoint) weak-evidence mail still goes to the model', async () => {
        llmService.classify.mockResolvedValue(makeLlmResult());

        await service.classify(weakOnly);
        await service.classify(subjectOnly);

        expect(llmService.classify).toHaveBeenCalledTimes(2);
      });

      it('mail the rules saw nothing in stays under its own option', async () => {
        const result = await service.classify(SAMPLES.irrelevantNoise, heldAll);

        expect(llmService.classify).not.toHaveBeenCalled();
        expect(result.escalation).toEqual({ reason: 'no-signal', outcome: 'held' });
        expect(result.suggestedStatus).toBeUndefined();
      });
    });

    describe("the model's answer", () => {
      it('is acted on when the model is confident', async () => {
        llmService.classify.mockResolvedValueOnce(
          makeLlmResult({ intent: EmailIntent.INTERVIEW, confidence: 0.9, suggestedStatus: ApplicationStatus.INTERVIEW_SCHEDULED }),
        );

        const result = await service.classify(SAMPLES.ambiguousPolite);

        expect(result.source).toBe('llm');
        expect(result.suggestedStatus).toBe(ApplicationStatus.INTERVIEW_SCHEDULED);
        expect(result.escalation).toEqual({ reason: 'competing-signals', outcome: 'model-answered' });
        expect(result.reviewOnly).toBeUndefined();
      });

      it('is not acted on when the model is unsure: no status, so nothing is suggested', async () => {
        llmService.classify.mockResolvedValueOnce(
          makeLlmResult({ intent: EmailIntent.REJECTION, confidence: 0.4, suggestedStatus: ApplicationStatus.REJECTED }),
        );

        const result = await service.classify(SAMPLES.ambiguousPolite);

        expect(result.source).toBe('llm');
        expect(result.suggestedStatus).toBeUndefined();
        expect(result.escalation).toEqual({ reason: 'competing-signals', outcome: 'model-declined' });
      });

      it('is acted on at exactly the acceptance threshold', async () => {
        llmService.classify.mockResolvedValueOnce(
          makeLlmResult({ intent: EmailIntent.REJECTION, confidence: EMAIL_CLASSIFICATION_LLM_ACCEPT_CONFIDENCE }),
        );

        const result = await service.classify(SAMPLES.ambiguousPolite);

        expect(result.suggestedStatus).toBe(ApplicationStatus.REJECTED);
      });

      it('is not acted on one step below the acceptance threshold', async () => {
        llmService.classify.mockResolvedValueOnce(
          makeLlmResult({ intent: EmailIntent.REJECTION, confidence: EMAIL_CLASSIFICATION_LLM_ACCEPT_CONFIDENCE - 0.01 }),
        );

        const result = await service.classify(SAMPLES.ambiguousPolite);

        expect(result.suggestedStatus).toBeUndefined();
      });
    });

    describe('when the model call fails', () => {
      it("keeps the rules' verdict as a review-only suggested action", async () => {
        llmService.classify.mockRejectedValueOnce(httpError(404));

        const result = await service.classify(SAMPLES.ambiguousPolite); // rules lean INTERVIEW (5 against 3)

        expect(result.source).toBe('rules');
        expect(result.intent).toBe(EmailIntent.INTERVIEW);
        expect(result.suggestedStatus).toBe(ApplicationStatus.INTERVIEW_SCHEDULED);
        expect(result.reviewOnly).toBe(true);
        expect(result.escalation).toEqual({ reason: 'competing-signals', outcome: 'model-failed' });
      });

      it('keeps a subject-only confirmation that the model could not be asked about', async () => {
        llmService.classify.mockRejectedValueOnce(httpError(404));

        const result = await service.classify(subjectOnly);

        expect(result.suggestedStatus).toBe(ApplicationStatus.AWAITING_RESPONSE);
        expect(result.reviewOnly).toBe(true);
      });

      it('has nothing to keep when the rules saw nothing', async () => {
        llmService.classify.mockRejectedValueOnce(httpError(500));

        const result = await service.classify(SAMPLES.irrelevantNoise);

        expect(result.suggestedStatus).toBeUndefined();
        expect(result.reviewOnly).toBeUndefined();
        expect(result.escalation).toEqual({ reason: 'no-signal', outcome: 'model-failed' });
      });

      it('lets a rate limit through, so the caller stops its batch and keeps its place', async () => {
        const limited = httpError(429);
        llmService.classify.mockRejectedValueOnce(limited);

        await expect(service.classify(SAMPLES.ambiguousPolite)).rejects.toBe(limited);
      });
    });

    describe('logging', () => {
      it('records the reason and the numbers, never the mail or the error request', async () => {
        (Logger.prototype.debug as unknown as jest.Mock).mockClear();
        (Logger.prototype.warn as unknown as jest.Mock).mockClear();
        llmService.classify.mockRejectedValueOnce(httpError(404));

        await service.classify(SAMPLES.ambiguousPolite);

        const text = loggedText();
        expect(text).toMatch(/\[Decision\] reason = competing-signals, outcome = model-failed, ruleIntent = interview/);
        expect(text).toMatch(/agreement = 0\.63, evidence = 5, rulesMatched = 2/);
        expect(text).not.toContain('MAIL-CONTENT-THAT-MUST-NOT-BE-LOGGED');
        expect(text.toLowerCase()).not.toContain('following up on your application');
        expect(text.toLowerCase()).not.toContain('schedule a call');
      });
    });
  });

  // -------------------------------------------------------------------------
  // LLM suggestedStatus validation via EmailIntentMapper
  // -------------------------------------------------------------------------

  describe('LLM suggestedStatus validation', () => {
    it('accepts a valid LLM suggestion within the intent category', async () => {
      // PROBABLY_NOT is in ALLOWED_STATUSES_BY_INTENT[REJECTION]
      llmService.classify.mockResolvedValueOnce(
        makeLlmResult({ intent: EmailIntent.REJECTION, confidence: 0.9, suggestedStatus: ApplicationStatus.PROBABLY_NOT }),
      );

      const result = await service.classify(SAMPLES.ambiguousPolite);

      expect(result.suggestedStatus).toBe(ApplicationStatus.PROBABLY_NOT);
    });

    it('rejects an invalid LLM suggestion and falls back to mapper default', async () => {
      // INTERVIEW_SCHEDULED is NOT a valid status for REJECTION intent
      llmService.classify.mockResolvedValueOnce(
        makeLlmResult({ intent: EmailIntent.REJECTION, confidence: 0.9, suggestedStatus: ApplicationStatus.INTERVIEW_SCHEDULED }),
      );

      const result = await service.classify(SAMPLES.ambiguousPolite);

      expect(result.suggestedStatus).toBe(ApplicationStatus.REJECTED); // mapper default for REJECTION
    });

    it('handles LLM returning no suggestedStatus, uses mapper default', async () => {
      llmService.classify.mockResolvedValueOnce(
        makeLlmResult({ intent: EmailIntent.CONFIRMATION, confidence: 0.75, suggestedStatus: undefined }),
      );

      const result = await service.classify(SAMPLES.ambiguousPolite);

      expect(result.suggestedStatus).toBe(ApplicationStatus.AWAITING_RESPONSE); // mapper default for CONFIRMATION
    });
  });

  // -------------------------------------------------------------------------
  // Result shape
  // -------------------------------------------------------------------------

  describe('result shape', () => {
    it('every rule-based result includes intent, confidence, source, matchedRules, and suggestedStatus', async () => {
      const result = await service.classify(SAMPLES.strongConfirmation);

      expect(result).toMatchObject({
        intent: expect.any(String),
        confidence: expect.any(Number),
        source: 'rules',
        matchedRules: expect.any(Array),
      });
    });

    it('every LLM result includes intent, confidence, source, reasoning, and suggestedStatus', async () => {
      llmService.classify.mockResolvedValueOnce(
        makeLlmResult({ intent: EmailIntent.REJECTION, confidence: 0.85, suggestedStatus: ApplicationStatus.REJECTED, reasoning: 'Tone indicates rejection.' }),
      );

      const result = await service.classify(SAMPLES.irrelevantNoise);

      expect(result).toMatchObject({
        intent: EmailIntent.REJECTION,
        confidence: 0.85,
        source: 'llm',
        reasoning: 'Tone indicates rejection.',
        suggestedStatus: ApplicationStatus.REJECTED,
      });
    });
  });
});
