---
bump: patch
---

- Native `review-round` now handles merge-resolution delta recovery and cross-base merge history resolution (`_reviewed_merge_sources`, `_pending_merge_resolutions`, `_record_merge_resolution_advice`, `_full_review_after_target_merges`), removing the remaining `merge-resolution` defers from `range-diff-git.ts` (Refs #618).
