---
bump: patch
---

- Preserve numeric child exit status and captured stdout/stderr in `spawnOutcome` and `spawnUtf8Exec` when `spawnSync` reports `EPIPE` after a subprocess exits without reading stdin (matching Python's `subprocess.run(..., input=...)`), preventing `VersionObservation.isolatedGit` from missing Git `< 2.41` `--no-lazy-fetch` `rc=129` deferrals and acquiring `ledger.jsonl.reviews.lock.sqlite` before defer.
