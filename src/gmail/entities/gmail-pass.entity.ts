import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';
import { PassStatus, PassTrigger } from '../interfaces/gmail-outcome.interface';

/**
 * One pass over the mailbox that had messages to look at. A pass that finds
 * nothing new is not recorded. No relations: the user is a plain id here, and
 * the foreign key lives in the migration.
 */
@Entity({ name: 'gmail_passes', schema: 'public' })
export class GmailPassEntity {
  @PrimaryGeneratedColumn({ name: 'id' })
  id: number;

  @Column({ name: 'user_id' })
  userId: number;

  @Column({ name: 'triggered_by', type: 'varchar', length: 32 })
  triggeredBy: PassTrigger;

  @Column({ name: 'status', type: 'varchar', length: 16, default: 'running' })
  status: PassStatus;

  /** The stored cursor when the pass began: where the history read started. Null for a backfill. */
  @Column({ name: 'cursor_before', type: 'varchar', nullable: true })
  cursorBefore: string | null;

  /** The history id the push (or the catch-up) announced. Null for a backfill. */
  @Column({ name: 'announced_history_id', type: 'varchar', nullable: true })
  announcedHistoryId: string | null;

  /** Where the history read ended, as Gmail reported it. */
  @Column({ name: 'read_to_history_id', type: 'varchar', nullable: true })
  readToHistoryId: string | null;

  /** The cursor the pass stored. Null when it held the cursor back (a failed message) or failed. */
  @Column({ name: 'committed_cursor', type: 'varchar', nullable: true })
  committedCursor: string | null;

  @Column({ name: 'message_count', type: 'int', default: 0 })
  messageCount: number;

  /** Messages left alone because an earlier pass had already settled (or parked) them. */
  @Column({ name: 'skipped_count', type: 'int', default: 0 })
  skippedCount: number;

  @Column({ name: 'started_at', type: 'timestamptz', default: () => 'now()' })
  startedAt: Date;

  @Column({ name: 'finished_at', type: 'timestamptz', nullable: true })
  finishedAt: Date | null;
}
