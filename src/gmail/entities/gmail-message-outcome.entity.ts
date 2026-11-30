import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * What became of one Gmail message, once per (user, message). Ids, labels and
 * numbers only: no subject, body or sender text. The outcome is plain text
 * (see MessageOutcomeKind) so later stages can add values without a migration.
 * No relations: the foreign keys live in the migration.
 */
@Entity({ name: 'gmail_message_outcomes', schema: 'public' })
@Index('uq_gmail_outcome_user_message', ['userId', 'gmailMessageId'], { unique: true })
export class GmailMessageOutcomeEntity {
  @PrimaryGeneratedColumn({ name: 'id' })
  id: number;

  @Column({ name: 'user_id' })
  userId: number;

  @Column({ name: 'gmail_message_id', type: 'varchar' })
  gmailMessageId: string;

  /** The pass that wrote the current outcome. */
  @Column({ name: 'pass_id', type: 'int', nullable: true })
  passId: number | null;

  @Column({ name: 'outcome', type: 'varchar', length: 32 })
  outcome: string;

  @Column({ name: 'reason', type: 'varchar', length: 64, nullable: true })
  reason: string | null;

  @Column({ name: 'intent', type: 'varchar', length: 64, nullable: true })
  intent: string | null;

  @Column({ name: 'confidence', type: 'double precision', nullable: true })
  confidence: number | null;

  /** `rules` or `llm`. */
  @Column({ name: 'source', type: 'varchar', length: 16, nullable: true })
  source: string | null;

  @Column({ name: 'escalation_reason', type: 'varchar', length: 32, nullable: true })
  escalationReason: string | null;

  @Column({ name: 'escalation_outcome', type: 'varchar', length: 32, nullable: true })
  escalationOutcome: string | null;

  @Column({ name: 'suggested_action_id', type: 'int', nullable: true })
  suggestedActionId: number | null;

  /** What the sender registry said about the sender when this was decided: a copy of the verdict, not a link to the row. */
  @Column({ name: 'sender_class', type: 'varchar', length: 32, nullable: true })
  senderClass: string | null;

  @Column({ name: 'sender_class_source', type: 'varchar', length: 16, nullable: true })
  senderClassSource: string | null;

  @Column({ name: 'sender_class_status', type: 'varchar', length: 16, nullable: true })
  senderClassStatus: string | null;

  /** How many times the message has been processed, this one included. */
  @Column({ name: 'attempts', type: 'int', default: 1 })
  attempts: number;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt: Date;

  /** Set by the service on every write (the retry delay is measured from it). */
  @Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
  updatedAt: Date;
}
