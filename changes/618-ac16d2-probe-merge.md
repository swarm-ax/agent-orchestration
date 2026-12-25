---
bump: patch
---

- Add pure TypeScript probe sample merging (AC-16d2, `#618`) under `engine/src/commands/assets/` (`probe-sample-match.ts`, `probe-sample-merge.ts` and barrel `entry-probe-merge.ts`), porting `_match_sample_groups`, `_preserve_provider_lock`, `_merge_group_sample` and `_merge_account_sample`; writes and tallies are returned instead of performed.
