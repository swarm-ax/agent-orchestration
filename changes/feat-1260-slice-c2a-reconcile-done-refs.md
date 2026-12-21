---
bump: patch
---

- Report `done` plan rows whose tracker refs are still open. `item sync` and `board --reconcile` now query the refs of non-dropped `done` rows. `item sync` prints an `advisory:` line naming the open ref and the `orch.py item <plan> <id> --state pending` command, and `item sync --receipt` adds an `open_done` list (only when non-empty). `board` adds the same advisory as a note and no longer lists a plan in `close_due` while a done row has an open ref. Done rows are never rewritten or reopened by `--apply`, and `dropped` rows are ignored (part of `#1260`).
