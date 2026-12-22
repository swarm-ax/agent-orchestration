---
bump: patch
---

- Move the operator-turn lock and the plan Items lock from `flock` to permanent SQLite lock files that Python and the TypeScript engine share (`Part of #618`): `<turn>.json.lock.sqlite` and `<plan>.items.lock.sqlite`, mode `0600`, `journal_mode=DELETE`, `BEGIN IMMEDIATE`. Every caller of each lock switches together. The engine's `operator-turn`, `item`, `decide`, `pause`, `resume`, `plan close` and `plan reopen` no longer need `python3` on `PATH`. `AO_PLAN_LOCK_FD` still lets the engine write a structured plan under the lock its Python parent holds. A lock held for 30 seconds now ends in a refusal instead of an unlimited wait; `operator-turn` exits 3 without changing the lease. Both runtimes also refuse a lock database with a foreign schema, and the engine refuses sidecars its owner cannot write. Stop sessions of earlier releases before updating: they still use the old lock files. `<ledger>.lock` stays on `flock`.
