---
bump: patch
---

- Handle `#498` (`self-assigned`) natively in `tick` so the plan owner's own finished thread prints `reconcile the item with its next milestone; no child result to collect` with the item update command instead of deferring, and add `self-assigned` to `DONE` in `commands/board/evaluation.ts` so it is not treated as an active worker during tier checks. Also answer `tick --help` and `tick -h` natively via `commands/shared/help.ts` when output is uncoloured UTF-8 (Part of #618).
