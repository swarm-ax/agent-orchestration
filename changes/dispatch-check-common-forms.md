---
bump: patch
---

- Handle `unverified` dispatch-check calls (missing, `unknown`, or `unverified` observed settings, including the `t3` observation advisory) and non-final-review replays of already-bound receipts (`exact_run: true`) natively in `engine/src/commands-dispatch/`, including both combined, while deferring legacy bindings, bound `--final-review` replays, conflicts, and mismatches before any write (Part of #618).
