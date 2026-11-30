import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Stage 3: the sender registry, and the sender class each outcome was decided
 * with. Dev first: prod runs no migrations on deploy.
 *
 * The registry is one standalone table with no foreign keys in either
 * direction. Class, source and status are plain text, not DB enums, so a later
 * stage adds a value without another migration.
 *
 * The seed is written out in full on purpose: a migration must not depend on
 * code that is later removed (the two domain constants this replaces). It is
 * idempotent and never overwrites a row, so a re-run cannot undo a hand edit.
 */
export const SENDER_REGISTRY_SEED_PLATFORMS: readonly string[] = [
    'workday.com', 'myworkday.com', 'myworkdayjobs.com', 'greenhouse.io', 'grnh.se',
    'lever.co', 'ashbyhq.com', 'smartrecruiters.com', 'jobvite.com', 'icims.com',
    'taleo.net', 'taleodirect.com', 'successfactors.com', 'bamboohr.com', 'workable.com',
    'teamtailor.com', 'recruitee.com', 'breezy.hr', 'dover.io', 'comeet.io',
    'comeet-notifications.com', 'hibob.com', 'hackerrank.com', 'codility.com',
    'hirevue.com', 'codesignal.com', 'testgorilla.com', 'karat.com',
];

export const SENDER_REGISTRY_SEED_JOB_BOARDS: readonly string[] = [
    'indeed.com', 'linkedin.com', 'linkedin.cn', 'glassdoor.com', 'alljobs.co.il',
    'drushim.co.il', 'jobmaster.co.il',
];

export class AddSenderRegistry1795530000000 implements MigrationInterface {
    name = 'AddSenderRegistry1795530000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS "sender_registry" (
                "id" SERIAL PRIMARY KEY,
                "domain" character varying(255) NOT NULL,
                "class" character varying(32) NOT NULL,
                "source" character varying(16) NOT NULL,
                "status" character varying(16) NOT NULL DEFAULT 'verified',
                "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
                "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now()
            )
        `);

        await queryRunner.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS "uq_sender_registry_domain"
            ON "sender_registry" ("domain")
        `);

        await queryRunner.query(
            `INSERT INTO "sender_registry" ("domain", "class", "source", "status")
             SELECT d, 'platform', 'seed', 'verified' FROM unnest($1::text[]) AS d
             ON CONFLICT ("domain") DO NOTHING`,
            [SENDER_REGISTRY_SEED_PLATFORMS],
        );
        await queryRunner.query(
            `INSERT INTO "sender_registry" ("domain", "class", "source", "status")
             SELECT d, 'job_board', 'seed', 'verified' FROM unnest($1::text[]) AS d
             ON CONFLICT ("domain") DO NOTHING`,
            [SENDER_REGISTRY_SEED_JOB_BOARDS],
        );

        // A snapshot of what the outcome was decided with; never a reference to the registry.
        await queryRunner.query(`
            ALTER TABLE "gmail_message_outcomes"
                ADD COLUMN IF NOT EXISTS "sender_class" character varying(32) NULL,
                ADD COLUMN IF NOT EXISTS "sender_class_source" character varying(16) NULL,
                ADD COLUMN IF NOT EXISTS "sender_class_status" character varying(16) NULL
        `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            ALTER TABLE "gmail_message_outcomes"
                DROP COLUMN IF EXISTS "sender_class_status",
                DROP COLUMN IF EXISTS "sender_class_source",
                DROP COLUMN IF EXISTS "sender_class"
        `);
        await queryRunner.query(`DROP INDEX IF EXISTS "uq_sender_registry_domain"`);
        await queryRunner.query(`DROP TABLE IF EXISTS "sender_registry"`);
    }
}
