---
bump: patch
---

- Add native `probe` write path (`runProbeCommand`, `ProbeCommandOptions`) under lock K for expired-lockout clearing and unseen-followup `seen_at` stamping, reusing K2a transactions, K2b provider line edits, and K2c followup edits (`probe-write.ts`, `probe-merge.ts`, exported from `entry-k6.ts`).
- Recompute expired-lockout clearing on the fresh under-lock snapshot so concurrent updates to other providers survive, and cap output at 10 lines (`… N more (rerun with --full)`) unless `--full` is passed.
- Run a dry-run preflight before acquiring lock K so deferred shapes (`--init`, `--fresh`, `--capabilities`, `--idempotency-key`, `--available`, `--low-threshold`, `--exhausted-threshold`, live probe sampling, `codex` harness, invalid provider group values, fast-tier config files, potentially ready followups, missing `--provider` targets, missing assets, invalid `--now`, `harnesses:`, approval refreshes, and unmodeled text shapes) produce zero output, leave `argv` unmutated, and create no lockfile.
- Add differential and regression tests against Python `orch.py probe` (`probe-write.process.test.ts`).
