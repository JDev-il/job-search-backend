---
applyTo: '**'
excludeAgent: 'cloud-agent'
---

# Review rules

Judge changes against what the repo itself states, not against general taste.

## Check against the spec

- For any change in `src/gmail/`, check it against `docs/gmail-write-integrity-spec.md`. When you report a violation, name the spec section.
- Before commenting on code a change relies on (a helper, a constant, a table), read its definition.

## Priorities

- High: a change that can lose mail, store or log mail text (subject, body, sender), or leave a migration that cannot be re-run or reverted.
- High: a failure that is silent, meaning not recorded, not parked, or not visible in the outcome record (spec section 4.1).
- Medium: an error that is swallowed, or a failure on one message that stops the others.
- Medium: behaviour that differs between the push, catch-up and backfill paths without a stated reason.
- Low: comment or wording accuracy.
- Skip: formatting (Prettier enforces it), naming taste, and `tsconfig` strictness flags.

## Evidence

- Give the file and line for each finding.
- When a conclusion depends on code, a table or a document you did not open, say which one.
- Name any new branch in a service that no test exercises.
