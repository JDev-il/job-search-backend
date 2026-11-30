---
applyTo: 'src/gmail/**/*.ts'
---

# Gmail pipeline rules

- Every run (push, catch-up cron, backfill) is a pass: a `gmail_passes` row, then one `gmail_message_outcomes` row per message, then the cursor commit.
- The cursor is committed to where the history read ended (`readToHistoryId`), not to the id the push announced. It stays put while a failed message is still due another try.
- Message states live in `utils/message-state.ts`: a message is processed, settled, parked or deferred. A failed message is retried after `RETRY_AFTER_MS`, up to `MAX_MESSAGE_ATTEMPTS`, then recorded `unverified`. A rate limit (429) stops the batch and does not count as an attempt.
- Writing an outcome sits outside the per-message `try` on purpose: it fails the pass and keeps the cursor.
- The live push path may auto-apply a status change that the rules produced. Backfill and catch-up only queue suggested actions (`queueOnly`).
- Domain lists are in `constants/gmail-data.ts` (`ATS_DOMAINS`, `JOB_BOARD_DOMAINS`). A sender matches only on the exact domain or a subdomain.
- Logs may carry message ids, domains, labels and counts. They never carry subject, body or sender text.
