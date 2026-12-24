---
bump: patch
---

- The engine now answers `log` when `--ref` is a number (`#N`, `N` or `pr-N`) on the `select`, `complete`, `friction` and `revert` events, writing the same ledger row as `orch.py`. `owner/repo#N` still goes to Python (`#617`, `#618`).
