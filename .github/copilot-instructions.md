# Copilot instructions: job-search-backend

NestJS 10, TypeORM 0.3 and PostgreSQL API for CV Tracker, a job-application tracker. TypeScript (CommonJS), jest 29 with ts-jest.

## Where things are

- `src/<domain>/` holds one feature each: controllers, services, entities, interfaces, constants, utils. Unit tests sit beside the file as `*.spec.ts`; e2e tests live in `test/`.
- `src/gmail/` is the Gmail Pub/Sub push, catch-up and backfill pipeline. Its contract and vocabulary are in `docs/gmail-write-integrity-spec.md`.
- `src/emails/` classifies mail by rules and escalates some of it to an LLM.
- `src/suggested-actions/` holds suggestions queued for the user to accept. The code says "suggested actions"; the table (`pending_actions`) and the route (`/pending-actions`) keep the older name.
- `src/data-source.ts` is the TypeORM CLI config; `src/app.module.ts` is the runtime config; `src/migrations/` holds schema changes.

## Conventions

- Prettier: single quotes, trailing commas everywhere. `strictNullChecks` and `noImplicitAny` are off in `tsconfig.json`.
- Entities added in the Gmail pipeline use `@Entity({ name, schema: 'public' })`, explicit snake_case columns, and no TypeORM relations; the foreign keys live in the migration.
- A new entity is registered in three places: the `entities` array in `app.module.ts`, the one in `data-source.ts`, and `TypeOrmModule.forFeature` in its module.
- Status-like columns (`status`, `outcome`, `triggered_by`) are plain `varchar`, not database enums. New tables use `timestamptz`; older tables use `timestamp`.
- Specs build small hand-made fakes cast `as any` (for example `gmail-outcomes.service.spec.ts`) instead of a Nest testing module.
- Never log or store mail subject, body or sender text. It is restricted Gmail user data. Outcome rows hold ids, labels and numbers only.

## Deploy and environment

- A push to `main` runs `.github/workflows/deploy.yml`: `git pull`, `npm install`, `npm run build`, `pm2 restart` on EC2. It runs no migration. A schema change is applied by hand on each database first, and code that queries a new table fails at runtime until then.
- `.env` holds credentials and is not read or printed. Tests and fixtures use synthetic mail only.

## Commands

- `npm run build`, `npm run start:dev`, `npm test` (rootDir `src`), `npm run test:e2e`.
- `npm run migration:run`, `npm run migration:revert`, `npm run migration:generate --name=<Name>`.
- `npm run lint` runs ESLint with `--fix` and so rewrites files; `npm run format` runs Prettier with `--write`.
- [TODO: ESLint ^9 with a legacy `.eslintrc.js`; confirm `npm run lint` runs as is, and whether CI runs lint or tests at all (the only workflow is the deploy).]
