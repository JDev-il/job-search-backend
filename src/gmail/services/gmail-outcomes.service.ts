import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { GmailMessageOutcomeEntity } from '../entities/gmail-message-outcome.entity';
import { GmailPassEntity } from '../entities/gmail-pass.entity';
import { MessageOutcome, MessageState, PassStatus, PassTrigger } from '../interfaces/gmail-outcome.interface';

/**
 * The record of what each pass did with each message. It is the memory that
 * lets a pass skip mail an earlier pass already settled, and that lets a
 * failing message be retried a few times and then parked instead of holding
 * the cursor back for ever. It never stores mail text.
 */
@Injectable()
export class GmailOutcomesService {
  constructor(
    @InjectRepository(GmailPassEntity)
    private readonly passes: Repository<GmailPassEntity>,
    @InjectRepository(GmailMessageOutcomeEntity)
    private readonly outcomes: Repository<GmailMessageOutcomeEntity>,
  ) { }

  async openPass(input: {
    userId: number;
    triggeredBy: PassTrigger;
    cursorBefore?: string;
    announcedHistoryId?: string;
    messageCount: number;
  }): Promise<number> {
    const saved = await this.passes.save(this.passes.create({
      userId: input.userId,
      triggeredBy: input.triggeredBy,
      status: 'running',
      cursorBefore: input.cursorBefore ?? null,
      announcedHistoryId: input.announcedHistoryId ?? null,
      messageCount: input.messageCount,
      startedAt: new Date(),
    }));
    return saved.id;
  }

  async closePass(passId: number, input: {
    status: PassStatus;
    readToHistoryId?: string;
    committedCursor?: string;
    skippedCount?: number;
  }): Promise<void> {
    await this.passes.update(passId, {
      status: input.status,
      readToHistoryId: input.readToHistoryId ?? null,
      committedCursor: input.committedCursor ?? null,
      skippedCount: input.skippedCount ?? 0,
      finishedAt: new Date(),
    });
  }

  /** What earlier passes stored for these messages, by Gmail message id. One query. */
  async statesFor(userId: number, messageIds: string[]): Promise<Map<string, MessageState>> {
    const states = new Map<string, MessageState>();
    if (messageIds.length === 0) return states;
    const rows = await this.outcomes.find({
      where: { userId, gmailMessageId: In(messageIds) },
      select: { gmailMessageId: true, outcome: true, attempts: true, updatedAt: true },
    });
    for (const row of rows) {
      states.set(row.gmailMessageId, { outcome: row.outcome, attempts: row.attempts, updatedAt: row.updatedAt });
    }
    return states;
  }

  /**
   * Writes the outcome of one attempt, replacing an earlier one for the same
   * message. Every field is written, absent ones as null, so a retry that
   * succeeds cannot keep the failed attempt's reason.
   */
  async record(input: {
    userId: number;
    messageId: string;
    passId: number | null;
    attempts: number;
    result: MessageOutcome;
  }): Promise<void> {
    const r = input.result;
    await this.outcomes.upsert(
      {
        userId: input.userId,
        gmailMessageId: input.messageId,
        passId: input.passId,
        outcome: r.outcome,
        reason: r.reason ?? null,
        intent: r.intent ?? null,
        confidence: r.confidence ?? null,
        source: r.source ?? null,
        escalationReason: r.escalationReason ?? null,
        escalationOutcome: r.escalationOutcome ?? null,
        suggestedActionId: r.suggestedActionId ?? null,
        senderClass: r.senderClass ?? null,
        senderClassSource: r.senderClassSource ?? null,
        senderClassStatus: r.senderClassStatus ?? null,
        attempts: input.attempts,
        updatedAt: new Date(),
      },
      { conflictPaths: ['userId', 'gmailMessageId'], skipUpdateIfNoValuesChanged: false },
    );
  }
}
