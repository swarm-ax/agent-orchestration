---
bump: patch
---

- Native `land-check` records the merged PR's lineage before it computes worktree advice, runs that advice with the landing lock released, and turns an advice failure (including unreadable assets on `--status`) into the inspect hint instead of a failure after the merge (#617).
