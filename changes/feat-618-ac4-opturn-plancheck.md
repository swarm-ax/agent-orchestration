---
bump: patch
---

- The engine answers `operator-turn --json` with the same envelope as `orch.py` (`#618`).
- The engine answers `plan-check` with `--multi-item`, `--plans-dir`, `--assets`, `--max-lines` and `--max-kb`, non-ASCII plans, long paths and headings, and Items rows that draw a warning (`#618`).
