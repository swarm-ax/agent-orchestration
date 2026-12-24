---
bump: patch
---

- The engine now answers `log` on `complete` after a `select` that carried a `rubric`, on an implementer `select` with `--run-id`, and on `failed`, `quota` or `stall` without `--failure-class`, writing the same ledger row and warnings as `orch.py` (`#617`, `#618`).
