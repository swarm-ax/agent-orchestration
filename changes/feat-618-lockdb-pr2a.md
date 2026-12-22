---
bump: patch
---

- Move the retro lock and both `tick` locks from `flock` to permanent SQLite lock files that Python and the TypeScript engine share (`Part of #618`): `<ledger>.retro.lock.sqlite`, `.conversations.tick.json.lock.sqlite` and `<plan>.tick.json.lock.sqlite`, mode `0600`, `journal_mode=DELETE`, `BEGIN IMMEDIATE`. Every caller of each lock switches together. `retro-check --upstream` and batch `tick` in the engine no longer need `flock` or `python3` on `PATH`. A lock held for 30 seconds now ends in the command's `restore access` refusal instead of an unlimited wait, and `tick` leaves its lock file in place when a plan closes. Stop sessions of earlier releases before updating: they still use the old lock files. `<ledger>.lock` stays on `flock`.
