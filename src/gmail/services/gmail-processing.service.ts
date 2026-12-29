import { Injectable, Logger } from '@nestjs/common';
import { ApplicationStatus, TERMINAL_STATUSES } from '../../applications/enums/application-status.enum';
import { isRateLimited } from '../../common/resilience';
import { EmailIntent } from '../../emails/enums/email.enum';
import { EmailClassificationResult, ParsedEmail } from '../../emails/interfaces/email.interface';
import { EmailClassificationService } from '../../emails/services/email-classification.service';
import { JobSearchEntity } from '../../job-search/entities/job-search.entity';
import { JobSearchService } from '../../job-search/job-search.service';
import { SuggestedActionType } from '../../suggested-actions/enums/suggested-action.enum';
import {
  SuggestedActionEvidence,
  SuggestedChange,
} from '../../suggested-actions/interfaces/suggested-action.interface';
import { SuggestedActionsService } from '../../suggested-actions/services/suggested-actions.service';
import { UserService } from '../../users/users.service';
import { GmailHistoryExpiredException } from '../exceptions/gmail-history-expired.exception';
import { GmailReconnectRequiredException } from '../exceptions/gmail-reconnect-required.exception';
import { MessageOutcome } from '../interfaces/gmail-outcome.interface';
import { GmailHistoryRead } from '../interfaces/gmail.interface';
import { SenderEntry } from '../interfaces/sender-registry.interface';
import { extractCompanyName } from '../utils/company-name';
import { dispositionOf, MAX_MESSAGE_ATTEMPTS } from '../utils/message-state';
import { hasNonLatinScript } from '../utils/script-hint';
import { GmailApiService } from './gmail-api.service';
import { GmailOutcomesService } from './gmail-outcomes.service';
import { SenderRegistryService, SenderRegistryUnavailableError } from './sender-registry.service';

/** A pass that has run this long is presumed stuck; a new notification may start its own. */
const STALE_PASS_MS = 20 * 60_000;

/** On-demand catch-up of recent mail (see backfillRecent). */
const BACKFILL_DAYS = 7;
const BACKFILL_MAX_MESSAGES = 50;
const BACKFILL_COOLDOWN_MS = 15 * 60_000;

/** What routing decided for one message (the processing log and the outcome record both read it). */
type Routed = Pick<MessageOutcome, 'outcome' | 'reason' | 'suggestedActionId'>;

/** What a batch did: whether a message is still due another try (the cursor must wait), and how many were left alone as already settled. */
interface BatchResult {
  held: boolean;
  skipped: number;
}

@Injectable()
export class GmailProcessingService {
  private readonly logger = new Logger(GmailProcessingService.name);

  constructor(
    private readonly userService: UserService,
    private readonly gmailApiService: GmailApiService,
    private readonly classificationService: EmailClassificationService,
    private readonly jobSearchService: JobSearchService,
    private readonly suggestedActionsService: SuggestedActionsService,
    private readonly outcomes: GmailOutcomesService,
    private readonly senders: SenderRegistryService,
  ) { }

  /**
   * Mailboxes with a pass in flight, and the latest historyId that arrived
   * for each while it ran. Process-local coordination, nothing is persisted:
   * with several app instances it degrades to the old behaviour, no worse.
   */
  private readonly running = new Map<string, { startedAt: number }>();
  private readonly queued = new Map<string, string>();

  /**
   * Gmail pushes one notification per change, seconds apart when several
   * emails land together, and each handler runs unawaited. Overlapping passes
   * would all read the same stored cursor and fetch + classify the same
   * messages again (a full message fetch is 60 quota units, plus an LLM call).
   * So only one pass runs per mailbox; anything arriving meanwhile is folded
   * into a single follow-up pass, which re-reads the cursor and so also covers
   * what the earlier notifications announced.
   *
   * Requests have timeouts, so a pass normally ends. If one is still "running"
   * after STALE_PASS_MS anyway, it is presumed stuck and the next notification
   * takes over rather than queueing behind it forever.
   *
   * `queueOnly` marks a catch-up pass (see GmailCatchUpService): it only ever
   * queues suggested actions. It applies to that pass alone, since anything that
   * queued up behind it came from real pushes. And a catch-up has nothing to
   * add to a pass that is already running, so it drops out instead of queueing.
   */
  public async processNotification(
    emailAddress: string,
    newHistoryId: string,
    options: { queueOnly?: boolean } = {},
  ): Promise<void> {
    const key = (emailAddress ?? '').toLowerCase();
    const current = this.running.get(key);
    if (current && Date.now() - current.startedAt < STALE_PASS_MS) {
      if (!options.queueOnly) this.queued.set(key, newHistoryId);
      return;
    }
    if (current) {
      this.logger.warn(`A pass for ${emailAddress} has been running for over ${STALE_PASS_MS / 60_000} minutes — starting a new one`);
    }

    const mine = { startedAt: Date.now() };
    this.running.set(key, mine);
    try {
      let next: string | undefined = newHistoryId;
      let passOptions = options;
      while (next !== undefined) {
        this.queued.delete(key);
        await this.processOnce(emailAddress, next, passOptions);
        passOptions = {};
        if (this.running.get(key) !== mine) break; // taken over while stuck: the newer pass owns the queue now
        next = this.queued.get(key);
      }
    } finally {
      // A failed pass never advanced the cursor, so whatever was queued behind
      // it is still covered by the next notification's read from that cursor.
      if (this.running.get(key) === mine) {
        this.running.delete(key);
        this.queued.delete(key);
      }
    }
  }

  private async processOnce(emailAddress: string, newHistoryId: string, options: { queueOnly?: boolean }): Promise<void> {
    const user = await this.userService.findByGmailEmail(emailAddress);
    if (!user) {
      this.logger.warn(`No user found for Gmail address: ${emailAddress}`);
      return;
    }

    if (!user.gmailHistoryId) {
      this.logger.warn(`User ${user.userId} has no stored historyId — skipping`);
      await this.userService.updateGmailHistoryId(user.userId, newHistoryId, emailAddress);
      return;
    }

    let read: GmailHistoryRead;
    try {
      read = await this.gmailApiService.readHistory(user.userId, user.gmailHistoryId);
    } catch (err) {
      if (!(err instanceof GmailHistoryExpiredException)) throw err;
      // Gmail dropped the history for this cursor, so the mail in between can't
      // be read any more. Restart from this notification; leaving the stale
      // cursor would fail every later push the same way.
      this.logger.warn(
        `Gmail history for user ${user.userId} has expired (cursor ${user.gmailHistoryId}) — restarting from ${newHistoryId}; mail received in between was not processed`,
      );
      await this.userService.updateGmailHistoryId(user.userId, newHistoryId, emailAddress);
      return;
    }
    this.logger.log(`Processing ${read.messageIds.length} new message(s) for user ${user.userId}`);

    // Nothing to read: no pass worth recording, only the cursor to move.
    if (read.messageIds.length === 0) {
      await this.userService.updateGmailHistoryId(user.userId, read.readToHistoryId ?? newHistoryId, emailAddress);
      return;
    }

    const passId = await this.outcomes.openPass({
      userId: user.userId,
      triggeredBy: options.queueOnly ? 'catch-up' : 'push',
      cursorBefore: user.gmailHistoryId,
      announcedHistoryId: newHistoryId,
      messageCount: read.messageIds.length,
    });

    const tally = { skipped: 0 };
    try {
      const batch = await this.processMessages(user.userId, read.messageIds, options, passId, tally);

      // The cursor goes to where the read reached, not to the id the push announced:
      // mail that landed before the read is then not read again, and an announced id
      // ahead of what Gmail returned can no longer skip mail. Without a read position
      // (Gmail omitted it) the announced id is used, as before.
      //
      // It stays where it is while a message that failed is still due another try:
      // the next pass reads the same range, skips what is settled, and retries only
      // that message. After MAX_MESSAGE_ATTEMPTS failures the message is recorded
      // `unverified` and stops holding the cursor, so one bad message cannot block the mailbox.
      const committed = batch.held ? undefined : (read.readToHistoryId ?? newHistoryId);
      if (committed) await this.userService.updateGmailHistoryId(user.userId, committed, emailAddress);

      await this.outcomes.closePass(passId, {
        status: batch.held ? 'partial' : 'complete',
        readToHistoryId: read.readToHistoryId,
        committedCursor: committed,
        skippedCount: tally.skipped,
      });
    } catch (err) {
      await this.closePassAsFailed(passId, { readToHistoryId: read.readToHistoryId, skippedCount: tally.skipped });
      throw err;
    }
  }

  /** Closing the record must never hide the error that ended the pass. */
  private async closePassAsFailed(
    passId: number,
    details: { readToHistoryId?: string; skippedCount?: number },
  ): Promise<void> {
    try {
      await this.outcomes.closePass(passId, { status: 'failed', ...details });
    } catch (closeErr) {
      this.logger.warn(`Could not close the record of pass ${passId}: ${(closeErr as { message?: string })?.message ?? closeErr}`);
    }
  }

  /**
   * Fetch, classify and route each message in order, and record what became of
   * each one.
   *
   * A message an earlier pass already settled is not fetched again. One that
   * failed is tried again only after RETRY_AFTER_MS, and recorded as
   * `unverified` after MAX_MESSAGE_ATTEMPTS failures. A failing message never stops the ones after
   * it, but while it is still due another try the batch reports `held`, and the
   * caller leaves the history cursor where it was. A rate limit is different: it
   * is ours, it is temporary, and every message after this one would fail the
   * same way, so the batch stops and the error propagates (nothing is recorded
   * for that message: the attempt did not count).
   */
  private async processMessages(
    userId: number,
    messageIds: string[],
    options: { queueOnly?: boolean } = {},
    passId: number | null = null,
    tally: { skipped: number } = { skipped: 0 },
  ): Promise<BatchResult> {
    const states = await this.outcomes.statesFor(userId, messageIds);
    const now = Date.now();
    let held = false;

    for (const messageId of messageIds) {
      const state = states.get(messageId);
      const disposition = dispositionOf(state, now);
      if (disposition === 'settled' || disposition === 'parked') {
        tally.skipped++;
        continue;
      }
      if (disposition === 'deferred') {
        held = true; // failed a moment ago: not yet, and the cursor waits for it
        continue;
      }

      const attempts = (state?.attempts ?? 0) + 1;
      let stage: 'fetch' | 'classify' | 'route' = 'fetch';
      let detail: Partial<MessageOutcome> = {};
      let result: MessageOutcome;
      try {
        const parsedEmail = await this.gmailApiService.fetchMessage(userId, messageId);
        // Never log message content (subject/body): it is restricted Gmail
        // user data and the server logs are not a place it should end up.
        this.logger.debug(
          `[${messageId}] fetched: senderDomain=${parsedEmail.senderDomain ?? 'n/a'}, bodyChars=${parsedEmail.bodyText.length}`,
        );
        stage = 'classify';
        // Who sent it comes first: the registry answers for senders that are known not to carry
        // application mail. A sender it does not know is classified as it always was.
        const sender = await this.senders.lookup(parsedEmail.senderDomain);
        detail = sender ? { senderClass: sender.class, senderClassSource: sender.source, senderClassStatus: sender.status } : {};
        const early = this.answerFromSender(sender);
        if (early) {
          this.logger.log(`[${messageId}] ${early.outcome}: ${early.reason}, domain=${parsedEmail.senderDomain ?? 'n/a'}`);
          result = { ...detail, ...early };
        } else {
          // Mail the rules saw nothing in reaches the model only from a platform
          // that carries application mail. Everything else (security alerts,
          // receipts, newsletters, job-board alerts) is answered by the rules alone.
          const fromApplicationPlatform = sender?.class === 'platform';
          const isAts = sender?.class === 'platform' || sender?.class === 'job_board';
          const classified = await this.classificationService.classify(parsedEmail, {
            llmWithoutRuleMatch: fromApplicationPlatform,
            // Mail the rules matched only weakly is held to the same rule.
            llmForWeakEvidence: fromApplicationPlatform,
          });
          detail = {
            ...detail,
            intent: classified.intent,
            confidence: classified.confidence,
            source: classified.source,
            escalationReason: classified.escalation?.reason,
            escalationOutcome: classified.escalation?.outcome,
          };

          // `source` tells held mail (rules) from model answers (llm), for counting.
          this.logger.log(
            `[${messageId}] intent=${classified.intent}, status=${classified.suggestedStatus}, source=${classified.source}, domain=${parsedEmail.senderDomain}` +
            (classified.escalation ? `, escalation=${classified.escalation.reason}/${classified.escalation.outcome}` : ''),
          );

          stage = 'route';
          let routed: Routed;
          // Mail in a script the pipeline cannot read says nothing for a different reason than mail that says nothing.
          if (!classified.suggestedStatus) routed = { outcome: 'no-action', reason: hasNonLatinScript(parsedEmail.subject) ? 'unsupported-language' : 'no-status' };
          else if (!parsedEmail.senderDomain) routed = { outcome: 'no-action', reason: 'no-sender-domain' };
          else routed = await this.routeClassifiedEmail(userId, parsedEmail, classified, isAts, options.queueOnly);
          result = { ...detail, ...routed };
        }
      } catch (err) {
        if (isRateLimited(err)) {
          this.logger.warn(`Rate limited while processing message ${messageId} — stopping this batch here`);
          throw err;
        }
        if (err instanceof SenderRegistryUnavailableError) {
          // Not this message's fault, and carrying on would read every sender as unknown: stop the pass, the cursor stays.
          this.logger.error(`${err.message} — stopping this pass, the cursor stays`);
          throw err;
        }
        const e = err as { message?: string; response?: { status?: number; data?: unknown }; config?: { url?: string } };
        const status = e.response?.status;

        if (stage === 'fetch' && status === 404) {
          // Gmail lists a message in the history even if it was deleted before
          // this pass got to it. Nothing will ever bring it back: settle it.
          this.logger.log(`[${messageId}] is no longer in the mailbox (HTTP 404) — settled`);
          result = { outcome: 'no-action', reason: 'message-gone' };
        } else {
          const parked = attempts >= MAX_MESSAGE_ATTEMPTS;
          this.logger.error(
            `Failed to process message ${messageId}: ${e.message ?? err}` +
            (status ? ` [HTTP ${status} from ${e.config?.url}]` : '') +
            (e.response?.data ? ` body=${JSON.stringify(e.response.data)}` : '') +
            (parked
              ? ` — unverified after ${attempts} attempts, it no longer holds the cursor back`
              : ` — will retry (attempt ${attempts} of ${MAX_MESSAGE_ATTEMPTS})`),
          );
          // Past the last attempt there is still no verdict for the message: store it
          // as `unverified` (a list to review) instead of leaving it `failed`.
          result = { ...detail, outcome: parked ? 'unverified' : 'failed', reason: `${stage}-failed${status ? `:${status}` : ''}` };
          if (!parked) held = true;
        }
      }

      // Outside the try on purpose: failing to write the record is a failure of
      // the pass (the cursor stays), not of this message.
      await this.outcomes.record({ userId, messageId, passId, attempts, result });
    }
    return { held, skipped: tally.skipped };
  }

  private readonly backfillStartedAt = new Map<number, number>();

  /**
   * Starts a backfill in the background unless this user ran one recently.
   * Returns false when it is too soon. Process-local, like the other guards.
   */
  public tryStartBackfill(userId: number): boolean {
    const last = this.backfillStartedAt.get(userId);
    if (last !== undefined && Date.now() - last < BACKFILL_COOLDOWN_MS) return false;
    this.backfillStartedAt.set(userId, Date.now());

    this.backfillRecent(userId).catch((err) => {
      if (err instanceof GmailReconnectRequiredException) {
        this.logger.warn(`Backfill for user ${userId} skipped: Gmail needs to be reconnected`);
        return;
      }
      this.logger.error(`Backfill for user ${userId} failed: ${err?.message ?? err}`);
    });
    return true;
  }

  /**
   * Catch up on the last few days of mail, e.g. after Gmail was reconnected
   * (the history cursor restarts from "now" then, so anything in between is
   * never read). Opt-in: nothing calls this automatically, because it spends
   * a classification per message.
   *
   * Replays oldest-first, so the newest email is seen last, and only ever
   * queues suggested actions: old mail must not silently overwrite what the user has
   * set by hand since.
   */
  public async backfillRecent(userId: number): Promise<void> {
    const messageIds = await this.gmailApiService.listRecentMessageIds(userId, BACKFILL_DAYS, BACKFILL_MAX_MESSAGES);
    this.logger.log(`Backfill for user ${userId}: ${messageIds.length} message(s) from the last ${BACKFILL_DAYS} days, suggested actions only`);
    if (messageIds.length === 0) return;

    const passId = await this.outcomes.openPass({ userId, triggeredBy: 'backfill', messageCount: messageIds.length });
    const tally = { skipped: 0 };
    try {
      const batch = await this.processMessages(userId, messageIds, { queueOnly: true }, passId, tally);
      await this.outcomes.closePass(passId, { status: batch.held ? 'partial' : 'complete', skippedCount: batch.skipped });
    } catch (err) {
      await this.closePassAsFailed(passId, { skippedCount: tally.skipped });
      throw err;
    }
  }

  /**
   * Routing rules:
   *  - rules-source classifications with a match → auto-apply (keeps current behavior).
   *  - LLM-source classifications → emit STATUS_CHANGE suggested action.
   *  - ATS-domain sender, regardless of source → emit LINK_THREAD_TO_APPLICATION
   *    with a candidate set, since the domain stub ("workday") gives no signal.
   *  - No match + intent=CONFIRMATION → emit AUTO_CREATE_APPLICATION.
   *  - No match + intent≠CONFIRMATION + plausible company → emit LINK_THREAD_TO_APPLICATION.
   *  - No match + nothing actionable → skip silently (existing behavior).
   */
  private async routeClassifiedEmail(
    userId: number,
    email: ParsedEmail,
    result: EmailClassificationResult,
    isAts: boolean,
    queueOnly = false,
  ): Promise<Routed> {
    const senderDomain = email.senderDomain!;
    // Thread-based fast path: a previous accept already linked this thread.
    if (email.threadId) {
      const linked = await this.jobSearchService.findByThreadId(userId, email.threadId);
      if (linked) {
        return this.suggestOrApplyStatusChange(userId, email, result, linked, /*forceQueue*/ queueOnly || !!result.reviewOnly);
      }
    }

    if (isAts) {
      return this.emitLinkThreadAction(userId, email, result, true);
    }

    const companyName = extractCompanyName(senderDomain);
    const existing = await this.jobSearchService.findMatchingApplication(userId, companyName);

    if (existing) {
      // Force queue when LLM was the source — we don't auto-apply lower-confidence calls —
      // and for a review-only answer (the rules' weak verdict kept when the model could not be asked).
      const forceQueue = result.source === 'llm' || !!result.reviewOnly || queueOnly;
      return this.suggestOrApplyStatusChange(userId, email, result, existing, forceQueue);
    }

    if (result.intent === EmailIntent.CONFIRMATION) {
      return this.emitAutoCreateAction(userId, email, result, companyName);
    }

    if (companyName) {
      return this.emitLinkThreadAction(userId, email, result, false, companyName);
    }

    this.logger.log(
      `No match for "${companyName}" and intent is ${result.intent} — skipping`,
    );
    return { outcome: 'no-action', reason: 'no-company' };
  }

  /** A queued suggested action is `suggested`; a duplicate (the same message was suggested before) still is. */
  private suggestedOutcome(created: { id?: number } | null): Routed {
    return created
      ? { outcome: 'suggested', suggestedActionId: created.id }
      : { outcome: 'suggested', reason: 'already-suggested' };
  }

  private async suggestOrApplyStatusChange(
    userId: number,
    email: ParsedEmail,
    result: EmailClassificationResult,
    target: JobSearchEntity,
    forceQueue: boolean,
  ): Promise<Routed> {
    const suggestedStatus = result.suggestedStatus!;
    const current = target.status as ApplicationStatus;

    // Same rule the accept path enforces: a closed application is reopened by
    // the user, never by an email. (Queueing would only make a suggested action that
    // can't be accepted.)
    if (TERMINAL_STATUSES.has(current)) {
      this.logger.log(`Skipped job ${target.jobId} (${target.companyName}): already closed (${current})`);
      return { outcome: 'no-action', reason: 'job-closed' };
    }
    if (current === suggestedStatus) {
      this.logger.log(`Skipped job ${target.jobId} (${target.companyName}): already ${current}`);
      return { outcome: 'no-action', reason: 'already-status' };
    }

    if (!forceQueue && result.source === 'rules') {
      // Rules path: status came from the deterministic INTENT_TO_STATUS table
      // valid by construction. Auto-apply.
      await this.jobSearchService.setStatus(userId, target.jobId, suggestedStatus);
      this.logger.log(
        `Auto-applied job ${target.jobId} (${target.companyName}) → ${suggestedStatus}`,
      );
      return { outcome: 'applied' };
    }

    // Queue for user confirmation.
    const evidence = this.buildEvidence(email, result);
    const suggested: SuggestedChange = {
      kind: SuggestedActionType.StatusChange,
      jobId: target.jobId,
      fromStatus: target.status,
      toStatus: suggestedStatus,
      intent: result.intent,
    };
    const created = await this.suggestedActionsService.create({
      userId,
      jobId: target.jobId,
      type: SuggestedActionType.StatusChange,
      evidence,
      suggestedChange: suggested,
      question: `Mark "${target.companyName}" as ${suggestedStatus}?`,
      gmailMessageId: email.messageId,
    });
    return this.suggestedOutcome(created);
  }

  private async emitAutoCreateAction(
    userId: number,
    email: ParsedEmail,
    result: EmailClassificationResult,
    companyName: string,
  ): Promise<Routed> {
    const evidence = this.buildEvidence(email, result, { extractedCompanyName: companyName });
    const suggested: SuggestedChange = {
      kind: SuggestedActionType.AutoCreateApplication,
      companyName,
      status: result.suggestedStatus!,
      intent: result.intent,
      threadId: email.threadId,
    };
    const created = await this.suggestedActionsService.create({
      userId,
      type: SuggestedActionType.AutoCreateApplication,
      evidence,
      suggestedChange: suggested,
      question: `Add a new application for "${companyName}" (${result.suggestedStatus})?`,
      gmailMessageId: email.messageId,
    });
    return this.suggestedOutcome(created);
  }

  private async emitLinkThreadAction(
    userId: number,
    email: ParsedEmail,
    result: EmailClassificationResult,
    isAtsSender: boolean,
    fallbackCompanyName?: string,
  ): Promise<Routed> {
    if (!email.threadId) {
      this.logger.debug(
        `[${email.messageId}] no threadId — cannot emit LINK_THREAD_TO_APPLICATION`,
      );
      return { outcome: 'no-action', reason: 'no-thread' };
    }
    const candidates = await this.jobSearchService.findLinkCandidates(
      userId,
      {
        companyName: fallbackCompanyName,
        senderDisplayName: email.senderDisplayName,
        subject: email.subject,
      },
      5,
    );
    if (candidates.length === 0) {
      this.logger.log(
        `[${email.messageId}] no candidate applications to link — skipping`,
      );
      return { outcome: 'no-action', reason: 'no-candidates' };
    }
    const evidence = this.buildEvidence(email, result, {
      isAtsDomain: isAtsSender,
      extractedCompanyName: fallbackCompanyName,
      candidates: candidates.map(c => ({
        jobId: c.jobId,
        companyName: c.companyName,
        status: c.status,
        applicationDate: c.applicationDate,
      })),
    });
    const intentValid = result.suggestedStatus !== undefined;
    const suggested: SuggestedChange = {
      kind: SuggestedActionType.LinkThreadToApplication,
      threadId: email.threadId,
      intent: result.intent,
      toStatus: intentValid ? result.suggestedStatus : undefined,
    };
    const hint = email.senderDisplayName ?? fallbackCompanyName ?? email.senderDomain ?? 'this thread';
    const created = await this.suggestedActionsService.create({
      userId,
      type: SuggestedActionType.LinkThreadToApplication,
      evidence,
      suggestedChange: suggested,
      question: `Which application does this email from "${hint}" belong to?`,
      gmailMessageId: email.messageId,
    });
    return this.suggestedOutcome(created);
  }

  private buildEvidence(
    email: ParsedEmail,
    result: EmailClassificationResult,
    extra: Partial<SuggestedActionEvidence> = {},
  ): SuggestedActionEvidence {
    return {
      gmailMessageId: email.messageId,
      gmailThreadId: email.threadId,
      senderDomain: email.senderDomain,
      senderDisplayName: email.senderDisplayName,
      subject: email.subject,
      snippet: email.snippet?.slice(0, 240),
      classification: {
        intent: result.intent,
        confidence: result.confidence,
        source: result.source,
        reasoning: result.reasoning,
      },
      ...extra,
    };
  }

  /**
   * What the sender alone settles, before any classification (and so before any model call): a marketing
   * or alert sender in the registry is `filtered`, and nothing is classified or changed. Null means "carry
   * on and classify": that is every other known sender (a job board's mail still goes to the rules) and
   * every sender the registry does not know. Not knowing a sender never holds its mail.
   */
  private answerFromSender(sender: SenderEntry | null): Routed | null {
    return sender && (sender.class === 'marketing' || sender.class === 'alert')
      ? { outcome: 'filtered', reason: `sender-${sender.class}` }
      : null;
  }
}
