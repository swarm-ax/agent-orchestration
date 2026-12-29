---
bump: patch
---

- The engine handles `launch --ledger` natively: ranking, the compiled brief, the selection receipt, gate resolution and the printed `dispatch-check` command all use that ledger. Gate resolution records the `--now` clock and an `idempotency_key` (#2966, part of #618).
