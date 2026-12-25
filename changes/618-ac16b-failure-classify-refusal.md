---
bump: patch
---

- Add **AC-16b** failure classification, refusal handling, and site J `.refusals.lock` locking primitives (`failure-classify.ts`, `failure-refusal.ts`, `entry-failure.ts`) under `engine/src/commands/assets/`, with differential tests against `orch_failure.py` and the `rowProvider` `provider_given === null` fix in `failure-ledger.ts` (Part of `#618`).
