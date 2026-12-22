---
bump: patch
---

- The engine Slice C dispatcher (`#617` Slice C6, `#1517` F1–F3) no longer lets the process environment leak into three ported commands. `usage` and `operator-turn` now use an explicit assets path given by the caller (an `--assets` flag still wins); `log` without `--now` hands over to `orch.py` unless the caller's `TZ` equals the process's (unset and empty differ), before creating the ledger or its lock; and `pause`, `resume`, `plan reopen` and the board's repository check read `PATH` and the other variables from the caller's environment, never from the process's (`python3` must sit on an absolute `PATH` entry).
