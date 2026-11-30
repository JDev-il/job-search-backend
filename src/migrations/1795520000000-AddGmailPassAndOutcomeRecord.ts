import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * The record of what each pass over the mailbox did with each message.
 * Dev first: prod runs no migrations on deploy.
 *
 * No enums, on purpose: `status`, `triggered_by` and `outcome` are plain text,
 * so later stages add values without another migration. Times are timestamptz
 * because the retry delay is measured from them.
 */
export class AddGmailPassAndOutcomeRecord1795520000000 implements MigrationInterface {
    name = 'AddGmailPassAndOutcomeRecord1795520000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS "gmail_passes" (
                "id" SERIAL PRIMARY KEY,
                "user_id" integer NOT NULL,
                "triggered_by" character varying(32) NOT NULL,
                "status" character varying(16) NOT NULL DEFAULT 'running',
                "cursor_before" character varying NULL,
                "announced_history_id" character varying NULL,
                "read_to_history_id" character varying NULL,
                "committed_cursor" character varying NULL,
                "message_count" integer NOT NULL DEFAULT 0,
                "skipped_count" integer NOT NULL DEFAULT 0,
                "started_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
                "finished_at" TIMESTAMPTZ NULL,
                CONSTRAINT "fk_gmail_pass_user"
                    FOREIGN KEY ("user_id") REFERENCES "users" ("user_id") ON DELETE CASCADE
            )
        `);

        await queryRunner.query(`
            CREATE INDEX IF NOT EXISTS "ix_gmail_pass_user_started"
            ON "gmail_passes" ("user_id", "started_at" DESC)
        `);

        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS "gmail_message_outcomes" (
                "id" SERIAL PRIMARY KEY,
                "user_id" integer NOT NULL,
                "gmail_message_id" character varying NOT NULL,
                "pass_id" integer NULL,
                "outcome" character varying(32) NOT NULL,
                "reason" character varying(64) NULL,
                "intent" character varying(64) NULL,
                "confidence" double precision NULL,
                "source" character varying(16) NULL,
                "escalation_reason" character varying(32) NULL,
                "escalation_outcome" character varying(32) NULL,
                "suggested_action_id" integer NULL,
                "attempts" integer NOT NULL DEFAULT 1,
                "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
                "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
                CONSTRAINT "fk_gmail_outcome_user"
                    FOREIGN KEY ("user_id") REFERENCES "users" ("user_id") ON DELETE CASCADE,
                CONSTRAINT "fk_gmail_outcome_pass"
                    FOREIGN KEY ("pass_id") REFERENCES "gmail_passes" ("id") ON DELETE SET NULL,
                CONSTRAINT "fk_gmail_outcome_suggested_action"
                    FOREIGN KEY ("suggested_action_id") REFERENCES "pending_actions" ("id") ON DELETE SET NULL
            )
        `);

        await queryRunner.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS "uq_gmail_outcome_user_message"
            ON "gmail_message_outcomes" ("user_id", "gmail_message_id")
        `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX IF EXISTS "uq_gmail_outcome_user_message"`);
        await queryRunner.query(`DROP TABLE IF EXISTS "gmail_message_outcomes"`);
        await queryRunner.query(`DROP INDEX IF EXISTS "ix_gmail_pass_user_started"`);
        await queryRunner.query(`DROP TABLE IF EXISTS "gmail_passes"`);
    }
}
