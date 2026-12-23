---
bump: patch
---

- `item handoff <plan>` runs in TypeScript (`engine/src/commands/plans/`, part of `#618`, AC-12b1): the redacted plan summary (phase, verified head, ready, active and blocked rows, owner decisions, approvals, remaining checks, artifacts, skills) and the next action, byte for byte as the Python oracle prints them. `item ready` now prints any title the oracle redacts instead of deferring it. `--json`, `--full`, dispatch receipts and pause records still defer to Python.
