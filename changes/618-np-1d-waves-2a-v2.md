---
bump: patch
---

- **Native engine routing defer clearance (NP-1d Waves 2a v2, #618, closes #2967):** Clear live `deferNow` paths in `select-implementer.ts` (skipped implementer offers without unmet UI/family preference, explicit `--role implementer`, and all valid complexity/risk pairs), `select-orchestrator.ts` (immutable `quotaReasonMask` from `ladder.excluded` on `orchestrator-self-*` selections and explicit `--run-id`), and `defer-gate-choice.ts` (orchestrator `--pool-busy` replacement and queue-for-next-batch decisions, deferring fail-closed whenever any pair of offers ties on `key[0..8]` before reset/renewal tie-breaking). Unportable and pinned cases continue to fail closed to Python with zero writes.
