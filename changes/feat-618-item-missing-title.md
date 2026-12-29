---
bump: patch
---
- Native `item` now creates a new row for a missing title without `--new` (matching Python's `_item_target` and `_apply_item`), and `missingItem` counts Unicode code points for astral paths (#618).
