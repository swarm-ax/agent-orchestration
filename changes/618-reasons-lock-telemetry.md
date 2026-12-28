---
bump: patch
---

- Name lock and ledger-conflict defer reasons in `engine-calls` instead of `other`, and record the reviews-lock wait (`lock_wait_ms`) and write tries (`attempts`) of `select` and `dispatch-check`; `shadow-counts.ts` reports the wait apart from the engine's own time.
