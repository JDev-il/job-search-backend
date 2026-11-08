# Gmail pipeline: write integrity, verification and vocabulary — design spec

**Status: design, partly applied. Stage 2 of section 12 (the TypeScript-only rename) and the escalation change from section 11 were applied to the working tree on 2026-11-08; nothing else in this document is implemented. Nothing is committed.**
Written 2026-11-08 from read-only inspection of the working tree. Sections 1 and 3 describe behaviour as inspected before the rename; code references use the names in the tree after it (the glossary lists the former names).

How to read the labels:
- **Verified** — read in the code on 2026-11-08; cited as `file › method` (method names, not line numbers, so the references survive edits).
- **Hypothesis** — inferred, not observed.
- **Decision** — taken by Jonathan.
- **Option** — a recommendation that is still open.

No employer names, mail subjects or mail text appear in this document. Real mail is restricted Gmail user data and must stay out of the repo and out of logs.

---

## 1. Problem

`job_search` is interactive state with several writers: the Gmail pipeline (event-driven) and the client's CRUD and accept/reject calls (user-driven). Nothing records who wrote what, in which pass, against which state, and the Gmail cursor moves independently of the rows it describes.

Verified consequences:

1. **Silent loss.** `GmailProcessingService › processMessages` logs and skips any non-rate-limit failure, and `processOnce` then sets the cursor to the notified historyId unconditionally.
2. **Deliberate loss.** When Gmail history has expired, `processOnce` restarts from the notified id and logs that mail in between "was not processed".
3. **Cursor can move backwards.** `UserService › updateGmailHistoryId` is an unconditional overwrite; there is no monotonic guard.
4. **Read position discarded.** `GmailApiService › getNewMessageIds` returns message ids only; the history response's own `historyId` is dropped, so a pass cannot record where its read reached.
5. **Stale writes.** Auto-apply (`suggestOrApplyStatusChange`) guards only on closed statuses and same-status; it has no recency or ordering check. The accept path (`SuggestedActionsExecutor › executeStatusChange`) reads `jobId`, `toStatus`, `intent` and ignores the `fromStatus` recorded on the suggested change.
6. **Deletes leave no trace.** `JobSearchService › removeApplicationRows` is a hard `DELETE`. `job_search` has no created/updated/version/deleted column. `pending_actions.job_id` is `ON DELETE SET NULL`, so a suggested action outlives its target.
7. **Overloaded ACCEPTED.** `SuggestedActionsReconciler › dropSatisfied` marks a suggested action ACCEPTED when the user already did the thing by hand (code comment: there is no "superseded" value; adding one is a Postgres enum migration). ACCEPTED therefore means either "the user clicked accept" or "already satisfied".
8. **Unobservable user writes.** `JobSearchService` add/update/remove log only `console.error` on failure.

## 2. Glossary (Decision)

| Term | Meaning | Former name (before the 2026-11-08 rename) |
|---|---|---|
| **SuggestedAction** | Durable record of a change the system suggests and the user decides. Applies nothing until accepted. | `PendingAction` (the table stays `pending_actions`) |
| **suggestedChange** | Typed, non-binding description of the change, discriminated by `kind`, stored as jsonb. The wire name stays `proposedChange`. Types: `SuggestedChange`, `*Suggested`. | `proposedChange`, `*Proposed` types |
| **suggest** | Create a SuggestedAction. | "propose" |
| **apply** | Execute a change against `job_search`. | execute |
| **accept / reject** | The user's decision on a SuggestedAction. | unchanged |
| **pass** | One run of the pipeline over a historyId range (push, catch-up, backfill, replay, transfer). | — |
| **single** | One discrete operation on one entity (add, edit, remove, accept, reject). | — |
| **option** | A recommendation in this document that is still open. | — |

"Proposal" is retired. `resolution` values (pending, accepted, rejected) and the `kind` string values (`STATUS_CHANGE`, `AUTO_CREATE_APPLICATION`, `LINK_THREAD_TO_APPLICATION`, `DRAFT_FOLLOW_UP`) are unchanged.

## 3. Writers of record (verified)

| Writer | Origin | Writes | Check against current state today |
|---|---|---|---|
| Webhook push pass (`processNotification`) | event | auto-applies a status on an existing row (rules verdict), creates suggested actions | skips closed and same-status rows; nothing on ordering |
| Catch-up cron (`*/15`) and backfill | event | suggested actions only (queue-only), cursor | unique index per user and message |
| `POST jobsearch/add`, `update`, `removemultiple` | user | save, overwrite, hard delete | none; last write wins |
| Accept / reject of a suggested action | user, on an event-derived suggested action | status, create, link thread | partial: target exists, not closed, adopts a row added by hand; ignores `fromStatus` |
| Gmail connect / disconnect (`UserService`) | user | tokens and cursor on `users` | none |
| Manual SQL, anything outside the app | external | anything | invisible to the app |
| The prod-to-local transfer (section 8) | transfer | rows in both databases | none yet |

Not inspected: the `applications` module has its own repository writes; whether it touches these tables is unverified.

## 4. Two-sided verification (the core rule)

### 4.1 Mailbox side: pass identity
Each pass records, at initiation: `user_id`, `trigger` (push | catch-up | backfill | replay | transfer) and `initiated_at_history_id` (the notified or mailbox id observed). After the history read it records `read_to_history_id` (the history response's own id). The cursor is committed (`committed_cursor`) only when the completeness check holds: **every message id in the range has a recorded outcome** (applied | suggested | no-action | conflict | failed).

A `failed` outcome blocks the cursor advance or is explicitly parked; it is never silent. Disagreement between the three ids is the diagnostic (it is the stale-id re-read already seen in testing). The cursor write becomes monotonic.

### 4.2 Data side: compare-and-set at the choke points
Every write declares its **source** and the **state it was decided against** (`expectedFrom`: the status for a status change; existence of the target; the thread-link state). Choke points: `setStatus`, `createAutoApplication` / `adoptExisting`, `setThreadId`, `removeApplicationRows`, `updateApplication`.

A write is applied only if the row is still in the expected state. Otherwise the outcome is `conflict`: nothing is written, the ledger records it, and a SuggestedAction carries it when a user decision is needed.

**Rule: user changes win.** An event never overwrites a row the user changed after the pipeline last wrote it. This generalises the existing rule that a closed application is reopened by the user, never by an email.

The accept path stays as it is and additionally compares the recorded `fromStatus`.

### 4.3 Slot constraint
`uq_pending_action_user_message` allows one SuggestedAction per `(user_id, gmail_message_id)`, so a conflict cannot be a second row for a message that already has one. **Option:** record conflicts in the ledger and surface them through the existing row.

## 5. Tagging and logging

Two axes, not one flag:

| Axis | Values |
|---|---|
| **origin** | event, user, transfer, external |
| **scope** | pass (recurring, anchored to a historyId range), single (one-off CRUD) |

Examples: an auto-apply is origin=event, scope=pass. Accepting a suggested action is origin=user, scope=single, carrying `source_message_id`. A hand edit is origin=user, scope=single. A replay is origin=event, scope=pass, trigger=replay.

Common fields: `origin`, `scope`, `user_id`, `entity`, `op`, `outcome`; plus `pass_id` for scope=pass and `source_message_id` for event-derived singles. Log lines and ledger rows use the same field names, so a grep and a SQL query line up.

Logs stay content-free: ids, labels, counts and numbers only — never subject, body or sender text (the existing rule in `processMessages`). User CRUD paths log through the Nest logger on success as well, not only `console.error` on failure.

## 6. Ledger (Option)

Two append-only tables:
- **pass**: `pass_id`, `user_id`, `trigger`, `initiated_at_history_id`, `read_to_history_id`, `committed_cursor`, `started_at`, `finished_at`.
- **ledger** (one row per message decision or single): `pass_id` (nullable for singles), `origin`, `scope`, `gmail_message_id`, `outcome`, `target_job_id`, `applied_status`, `suggested_action_id`, `created_at`.

Also: `resolved_by` (user | reconciler) on SuggestedAction, to split the ACCEPTED overload.

**Alternative / complement:** `updated_at` and a version on `job_search` — a cleaner compare basis, but a schema change on the core table. **Open decision.**

Limits: an out-of-band edit that lands on the same value is invisible to the ledger; edits to fields the pipeline never writes do not matter to it.

## 7. Deletes (Option)

A hard delete leaves nothing to compare against. Either soft delete (`deleted_at`) or a ledger tombstone (`outcome = target-deleted`). The pipeline never recreates a row whose target was deleted. An add/update-only transfer cannot express deletion, so the transfer needs soft deletes or delete events.

## 8. Local and prod alignment

**Working assumption (to be confirmed):** one-way, prod to local. Prod is the single writer and source of truth; local is a disposable replica, so no conflict rules are needed.

- The transfer is itself a writer (origin=transfer, scope=pass) and obeys 4.1 and 4.2: verify before apply, idempotent, add/update/delete-aware.
- Column allow-list. **Never transfer** `users.gmail_access_token`, `users.gmail_refresh_token` or `users.gmail_history_id` (the tokens and cursor live in the same row). Local keeps its own cursor; copying prod's would make local skip or re-read mail.
- Verification before apply: compare as-of watermarks and row sets.
- Keys: `pending_actions` already has `(user_id, gmail_message_id)`. `job_search` has no stable external key (`gmail_thread_id` is nullable and not unique); a one-way replica can key on prod `job_id`.
- **Hypothesis (unverified):** the existing push subscription points at the prod host, so dev sees mail only through the catch-up cron, with its own cursor and database.

## 9. Rename plan (Decision) — applied 2026-11-08

- Backend code adopts the `suggest` base term everywhere, including the entity property `suggestedChange`. **TypeScript-only**: no migration, no client change.
- DB names stay: table `pending_actions`, the two enum types, the two foreign keys, the two indexes, the jsonb column `proposed_change`. TypeORM mapping carries the difference.
- The route stays `pending-actions`. The wire contract is frozen: `SuggestedActionResponseDto` field names (including `proposedChange`) and the `kind` string values do not change. `HelperService › toResponse` is the single translation point between the internal `suggestedChange` and the wire `proposedChange`.
- Size before the rename (2026-11-08): `PendingAction` 136 occurrences in 15 non-spec files (+18 in 2 spec files); `proposedChange`/`proposed_change` 21 in 9 (+3 in 2); `*Proposed` types 13 in 3; `propose…`/"proposal" 11 in 4 (+7 in 2).
- Rename-only change, no behaviour mixed in. The earlier default name `payload` was dropped in favour of `suggestedChange`. The Angular client was not inspected.

**Result (2026-11-08).** 23 files edited; `src/pending-actions` renamed to `src/suggested-actions` (11 files renamed). Left unchanged on purpose: `src/migrations/**` (TypeORM identifies migrations by class name), every snake_case DB identifier, the route `pending-actions`, the DTO field `proposedChange`, the `kind` string values, and the lifecycle state `PENDING`. Two sets of strings still carry the old words, deliberately:
- three `BadRequestException('proposedChange does not match action type')` messages, which quote the wire field name;
- the client-visible messages `Pending action not found` and `Pending action already <state>` in `SuggestedActionsService`, left until the client has been looked at (it may match on the text).

Verification: full suite 15 suites / 210 tests passing before and after the rename; `tsc --noEmit` clean (a deliberate break fails the gate); TypeORM entity metadata built offline for the old and new trees is identical for every table except the TypeScript property name `proposedChange` to `suggestedChange` (the column `proposed_change` is unchanged); controller path, guards, handlers and enum string values identical; the JSON returned by `toResponse` is byte-identical.

Heads-up for later migrations: the entity metadata names the two foreign keys `FK_…` (TypeORM-generated), while the original migration created them as `fk_pending_action_user` and `fk_pending_action_job`. Harmless with `synchronize: false`, but `migration:generate` will probably emit rename statements for them (inference, not tested).

## 10. Evaluation: a style corpus, not a single case

No single mail is the reference case. Any real mail is one sample of a style. Tuning to one sample is the failure to avoid.

Corpus axes:
- **intent**: confirmation, rejection, interview, assessment, follow-up, none
- **sender class**: direct company domain; ATS platform in `ATS_DOMAINS`; ATS platform not in it; job board; marketing or alert
- **template style**: boilerplate vs free-form human
- **language**: English, Hebrew, mixed
- **signal location**: subject only, body only, both
- **wording variants of a known phrase**: inserted auxiliary ("we decided" vs "we have decided"), tense, synonym, punctuation and apostrophes
- **noise**: quoted replies, signatures, legal footers

Method: labelled corpus kept outside the repo; LLM replaced by a stub that throws, so nothing leaves the machine; report wrong-settle rate before settle rate; design on one split and report on a held-out split. The exact-substring matcher (`text.includes(phrase)`) makes the wording-variant axis the one most likely to expose gaps; a tokenised matcher is a follow-up, not part of this spec.

## 11. Adjacent defects (out of scope here; tracked separately)

- **Routing.** A platform sender absent from `ATS_DOMAINS` (example: `join.com`) takes the company-from-domain path (`extractCompanyName('msg.join.com')` gives `join`). `findMatchingApplication` matches `LIKE '%name%'`, and a rules verdict auto-applies on a live pass, so an open application whose name contains the stub can be changed. `findLinkCandidates` ranks by substring token overlap, so generic words in a subject or sender name tie with real company names. Demonstrated 2026-11-08 with a synthetic tracker against the real code.
- **Escalation scope.** Evidence floor, reason-keyed gate, model-failure fallback and acceptance threshold were designed and tested in a scratch copy with stubs, and **applied to the working tree on 2026-11-08 (uncommitted)**: full suite 15 suites / 210 tests passing (188 before, 22 new tests), typecheck clean. Tested on synthetic text only; no real mail has been run through it.
- **Model.** The structured-classification model returns 404 for the current project; the model call is effectively dead.

## 12. Staging (Option)

1. Vocabulary (this document) — done.
2. TypeScript-only rename — done 2026-11-08.
3. Tagging, pass identity and logging (no behaviour change).
4. Ledger and the completeness check; the cursor advances only on a verified range.
5. Compare-and-set at the choke points; `resolved_by`.
6. Soft delete or tombstones.
7. The transfer.

Each stage is its own change, with its own tests and its own consent.

## 13. Status of claims

**Verified in code, 2026-11-08:** everything marked Verified above.

**Verified by Jonathan's own queries:** on 2026-11-05 the dev database had 0 `pending_actions` rows and 0 auto-created applications.

**Unverified:**
- the push subscription target (prod or dev);
- whether any specific past mail reached either environment;
- which fields the Angular client reads;
- Gmail's history retention (documented behaviour of about a week; not tested here);
- coverage of the wording variants (no corpus exists yet).

## 14. Open decisions

1. ~~Name for the renamed `proposedChange`~~ — closed: `suggestedChange`.
2. Ledger, `updated_at` and version, or both.
3. Soft delete or ledger tombstone.
4. Transfer direction (one-way prod to local is assumed).
5. Whether DB-level names ever change (assumed no).
6. Where the ledger tables live and who prunes them.
