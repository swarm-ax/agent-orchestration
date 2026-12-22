---
bump: patch
---

- Move the two landing locks from `flock` to permanent SQLite lock files that Python and the TypeScript engine share (`Part of #617`, under the `#618` lock exception): the per-target lock `land.<sha256(target)>.lock.sqlite` beside the ledger and the receipt's queue lock `<receipt>.queue-<range-hash>.lock.sqlite`, mode `0600`, `journal_mode=DELETE`, `BEGIN IMMEDIATE`. Every caller of each lock switches together; `.reviews.lock` and the idempotency locks stay on `flock`. A landing that waits 30 seconds for a held lock now holds (exit 3), or for the merged-receipt reconciliation exits 1, before any forge mutation, instead of waiting without limit; `--wait-checks` still bounds the wait by its budget. Stop landings of earlier releases before updating: they still lock the old `.lock` files, so they do not exclude new landings.
