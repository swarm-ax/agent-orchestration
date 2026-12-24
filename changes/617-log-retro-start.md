---
bump: patch
---

- The engine now answers `log --event retro --repo R --phase start`, with `--if-due` and `--closed-issue`, taking the same retro lock and writing the same ledger row and lines as `orch.py`. Closing a retro still goes to Python (`#617`, `#618`).
