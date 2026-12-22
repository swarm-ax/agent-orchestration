---
bump: patch
---

- Forward `env.env` from `editPlan` (`engine/src/commands/plans/plan-file.ts`) to `withPlanLock` so `pause`, `resume`, `plan reopen`, and `plan close` resolve `python3` (and `AO_PLAN_LOCK_FD`) from the caller's environment rather than `process.env` (part of `#617`). Remove the cleared `scriptc 0.5.2` blocker sites (`Buffer.at`, `.join()`, and dynamic keyed reads) and the stale `plan-catalog/lock.ts` `process.env` note from `engine/src/slice-router/README.md`.
