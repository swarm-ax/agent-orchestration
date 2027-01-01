---
bump: patch
---

- Replay behaviour scenarios in parallel with repository validation when replay inputs change, and require a successful replay decision before a merge batch can land.
- Retry batches when the behaviour runner is interrupted and its dependent check reports failure.
