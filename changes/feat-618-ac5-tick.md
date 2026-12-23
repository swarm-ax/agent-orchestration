---
bump: patch
---

- The engine's `tick` over a plans folder prints the recovery blocks of stalled, failed, interrupted, cancelled, quota, finished, unassigned and not-open conversations, and claims them for the day like `orch.py` (`#618`).
