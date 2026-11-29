---
applyTo: 'src/gmail/**/*.ts'
---

# Gmail pipeline rules

- Every run (push, catch-up cron, backfill) is a pass: a `gmail_passes` row, then one `gmail_message_outcomes` row per message, then the cursor commit.
- The cursor is committed to where the history read ended (`readToHistoryId`), not to the id the push announced. It stays put while a failed message is still due another try.
- Message states live in `utils/message-state.ts`: a message is processed, settled, parked or deferred. A failed message is retried after `RETRY_AFTER_MS`, up to `MAX_MESSAGE_ATTEMPTS`, then recorded `unverified`. A rate limit (429) stops the batch and does not count as an attempt.
- Writing an outcome sits outside the per-message `try` on purpose: it fails the pass and keeps the cursor.
- The live push path may auto-apply a status change that the rules produced. Backfill and catch-up only queue suggested actions (`queueOnly`).
- Sender classes (platform, job board, marketing, alert, employer) are rows of the `sender_registry` table, read through `SenderRegistryService`. They are not constants in the code. A sender matches on whole labels only (its own domain or a parent domain), so `evilgreenhouse.io` is not `greenhouse.io`.
- Failing to read the registry (`SenderRegistryUnavailableError`) stops the pass and keeps the cursor. It must never be read as "unknown sender". A model-written row never replaces a seed or manual row.
- Mail from a `marketing` or `alert` sender is recorded `filtered` before any classification and never reaches the model. A sender the registry does not know is classified exactly as before; nothing holds its mail. `job_board` is annotation only: its mail is still classified by the rules, and only `platform` mail may reach the model when the rules find nothing or little.
- Logs may carry message ids, domains, labels and counts. They never carry subject, body or sender text.
