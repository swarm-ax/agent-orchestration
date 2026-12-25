---
bump: patch
---

- Add a shared read-only worktree summary reader (`engine/src/commands/board/worktree-summary.ts`) matching Python's `orch_worktrees.worktree_advisory` so `tick` and `board` answer hosts with `.worktrees-*.json` files instead of deferring when the summary is safe and unconfigured, and emit the exact advisory note when stale or above threshold; defer `worktrees` preferences, `Worktrees` policy overrides, and unmodelled edge cases (Part of `#618`).
- Re-check `host.quality && next.stalled` under the claim lock in `engine/src/commands/board/claim.ts` before writing `.conversations.tick.json` so a concurrent reset or UTC-midnight tick releases the lock and defers instead of silently dropping Python's quality rows (Part of `#618`).
