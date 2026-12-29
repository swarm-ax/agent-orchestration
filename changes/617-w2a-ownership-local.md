---
bump: patch
---

- Let `orch worktrees ownership` report complete snapshots on hosts with history: completed and reviewed runs close, a reviewer stays protected until its verdict, an open ledger attempt without a locator is omitted when a valid sessions export is passed or it is at least 24 h old, idle plan items need no locator, an active one is left to the export when it lists the item's thread, a plan without `Repo:` is another repository's only when nothing in it names this one, a user's own plan symlinks are read, and failures name `file:line` (Part of #1062). Out of scope: the shared Items parser (`plan-catalog/boundary.ts`) still rejects a plan that only quotes a marker inline or in an indented comment.
