---
bump: patch
---

- Native policy field parsing accepts `Board.default_repo`, `Board.state_prefixes`, `Review-options.auto_activating_exclude`, `Review-options.hygiene_paths`, `Review-options.cross_family_high_risk`, `Review-options.by_harness` (with nested unknown-key projection matching Python), `Priority.skill_reach`, `Priority.thresholds`, the remaining `Retro` options (`advise_on_land`, `advise_on_item_done`, `min_gap_hours`, `bypass_severity`, `reservation_hours`, `hold_dedupe_minutes`), and safe `High risk` character-class globs containing `.`, `_`, or `-` without handing off to Python.
