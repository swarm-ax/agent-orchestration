---
bump: patch
---

- Answer already-recorded fast service-tier runs natively in `history` and `history --usage` with `tryLockDb` write-lock parity, keeping `source: t3` + `provider_driver: codex` + `flex` (no `provider`) native on `--usage` and deferring other `flex` shapes and local quirk deviations (part of #618, part 2 of split from #3643).
