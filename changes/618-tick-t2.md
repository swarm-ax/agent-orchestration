---
bump: patch
---

- Handle `tick` argument refusals natively on hosts with assets, plans, and ledger by validating with `tickHost` before returning refusals.
- Support `tick --full` natively in the TypeScript engine, uncapping owners, blocks, assignments, worker IDs, commands, and unobserved thread IDs.
- Port Codex recovery steps (`alert.harness === "codex"`) in `tick` recovery blocks.
