---
bump: patch
---

- Add pure TypeScript probe sample merging engine (AC-16d, `#618`) under `engine/src/commands/assets/` (`probe-sample-helpers.ts`, `probe-sample-merge.ts`, and dedicated barrel `entry-probe-sample.ts`), porting `_probe_window_statuses`, `_summarize_groups`, `_is_error_exhaustion`, `_scope_recovered_in_probe`, `_keep_error_exhaustion`, `_quota_samples`, `_keep_unprobed_policies`, `_notice_policy_change`, `_match_sample_groups`, `_preserve_provider_lock`, `_merge_group_sample`, and `_merge_account_sample` with pure `{ fields, clear, emits, tallyDelta, worst }` returns for lock-safe `editAssetsTransaction` integration.
