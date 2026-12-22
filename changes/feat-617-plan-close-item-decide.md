---
bump: patch
---

- The engine Slice C dispatcher (`#617`) now closes plans natively: `plan close <name> --note … [--outcome done|dropped] [--now …]` rewrites the Items table, adds the closure marker and note, and prints the same advisory and `action:` lines as `orch.py`, byte for byte. Anything it cannot reproduce exactly (a table without the nine standard columns, receipts or a forge cache beside the plan, a `swarmready` store or a relative entry on `PATH`, a `--now` without an explicit offset) still hands over to `orch.py` before a file or lock is created. `pause`, `resume` and `plan reopen` also stop deferring when the plan was already replaced and only the final sync failed: they answer exit 1 with the new plan on disk, and the lock file is opened read-write like Python's.
