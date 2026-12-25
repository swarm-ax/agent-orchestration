---
bump: patch
---

- Add native `probe` write/merge path (`runProbeCommand`, `ProbeCommandOptions`, `ProbeSample`) under lock K using K2a transactions, K2b provider line edits, and K2c followup `seen_at` stamping (`probe-write.ts`, `probe-merge.ts`, exported from `entry.ts`).
- Recompute expired-lockout clearing and injected account sample merges on the fresh under-lock snapshot so concurrent updates to other providers survive.
- Run a dry-run preflight before acquiring lock K so deferred shapes (`--init`, `--fresh`, `--capabilities`, `--idempotency-key`, `--available`, live probe sampling, missing assets, invalid `--now`, `harnesses:`, approval refreshes, and unmodeled text shapes) produce zero output, leave `argv` unmutated, and create no lockfile.
- Add differential and unit tests against Python `orch.py probe` (`probe-write.process.test.ts`).
