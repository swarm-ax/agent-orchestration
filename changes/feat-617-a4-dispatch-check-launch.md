---
bump: patch
---

- `engine/src/commands-dispatch/entry.ts` adds `runDispatchCheck` and `runLaunch`, TypeScript answers for the cases where `orch.py` writes no state (`#617` A4). `launch --check-brief FILE` runs the existing `briefStream` check and reports the same missing fields, `ok` line and `action:` text, and `launch` answers its usage refusals. `dispatch-check` answers only a blank `--ref` or a malformed `--expected`, and only when no assets file, ledger, plans directory or repo policy exists. Every other argument shape, and every well-formed `--expected`, returns `defer` so Python records the gate and ledger rows. Nothing calls these functions yet, so command output is unchanged.
