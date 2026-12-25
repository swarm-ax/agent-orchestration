---
bump: patch
---

- Add pure TypeScript probe sample helpers (AC-16d1, `#618`) under `engine/src/commands/assets/` (`probe-sample-helpers.ts` and dedicated barrel `entry-probe-sample.ts`), porting `_probe_window_statuses`, `_summarize_groups`, `_is_error_exhaustion`, `_scope_recovered_in_probe`, `_keep_error_exhaustion`, `_quota_samples`, `_keep_unprobed_policies`, and `_notice_policy_change` along with shared policy/lock classifiers (`restrictivePolicy`, `policyOnlyGroup`, `groupModelNames`, `isLockCarrier`, `modelLockedUntil`, `parseMs`, `quotaStatus`, `sampledWindows`, `windowUsage`, `STATUS_RANK`).
