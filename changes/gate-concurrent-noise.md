---
bump: patch
---

- Keep the native `land-check`, `select`, `dispatch-check`, `review-round` and `scope` from deferring or failing when unrelated work runs beside them: a file or ledger that changes during a read is read once more, and a sibling worktree's `[branch "<name>"]` section no longer changes the Git inputs they watch.
- Keep `land-check` from deferring when only the `updated` line in the header of `assets.yaml` changes; any other change still defers.
- Keep `board` from deferring when a plan changes once while it reads: it reads everything once more, and defers only if a plan changes again.
