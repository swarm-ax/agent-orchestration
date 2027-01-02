---
bump: patch
---

- Native `review-round` now verifies mixed `merge-resolution`, `range-diff`, and `delta_from` histories during `--resolves` and `--merge-from` validation instead of deferring to Python (Refs #618).
