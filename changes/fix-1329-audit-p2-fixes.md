---
bump: patch
---
- Fix `final_pending` blocking findings returning `illegal-transition` by emitting `surgical_hard_fail`, skip generated/lockfile paths and handle multi-language comments in `debugFindings`, avoid endless `depth` resets for zero-LOC parents in `inferLineage`, and allow `sizeBudgetLoc: 0` to disable `size-budget` (Part of #1329).
