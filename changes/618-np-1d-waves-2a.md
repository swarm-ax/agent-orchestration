---
bump: patch
---

- **Native engine routing defer clearance (NP-1d Waves 2a, #618):** Clear live `deferNow` paths in `select-implementer.ts` (skipped implementer offers without unmet UI/family preference, explicit `--role implementer`, and all valid complexity/risk pairs), `select-orchestrator.ts` (quota exclusions mask on `orchestrator-self-*` selections and explicit `--run-id`), and `defer-gate-choice.ts` (orchestrator `--pool-busy` replacement and queue-for-next-batch decisions). Unportable and pinned cases continue to fail closed to Python with zero writes.
