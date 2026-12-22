---
bump: patch
---

- Move the ledger writers' lock from `flock` on `<ledger>.lock` to a permanent SQLite lock file that Python and the TypeScript engine share (`Part of #618`): `<ledger>.write.lock.sqlite`, and `<ledger>.usage.jsonl.write.lock.sqlite` for a split usage stream, mode `0600`, `journal_mode=DELETE`, `BEGIN IMMEDIATE`. The names differ from the index store's `<ledger>.lock.sqlite`, which it takes while a Python writer holds the ledger. Every caller switches together. The engine's `log` and `usage` no longer need `flock` or `python3` on `PATH`. A lock held for 30 seconds now ends in a refusal instead of an unlimited wait; an engine command that times out writes nothing and hands over to Python, which waits up to 30 seconds more. Stop sessions of earlier releases before updating: they still lock `<ledger>.lock`, so they do not exclude new writers.
