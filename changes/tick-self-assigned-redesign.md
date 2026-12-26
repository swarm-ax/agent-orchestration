---
bump: patch
---

- Handle `#498` (`self-assigned`) natively in `tick` so the plan owner's own finished thread prints `reconcile the item with its next milestone; no child result to collect` with the item update command instead of deferring, add `self-assigned` to `DONE` in `commands/board/evaluation.ts` so it is excluded from active tier-action checks, and persist `#498` alerts in `.conversations.tick.json` as `finished-unreported` so Python `board` and `tick` continue to read the state file cleanly (Part of #618, Part of #2043).
