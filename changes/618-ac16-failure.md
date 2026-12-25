---
bump: patch
---

- Add **AC-16a** un-wired helpers for the TypeScript `failure` port under `engine/src/commands/assets/` (`failure-args.ts`, `failure-ledger.ts`), covering strict argument parsing, clock/repo/local-catalog guards, evidence redaction/hashing, refusal/failure/rate-limit ledger scans, and deduplicated friction row appends, without creating `entry.ts` (reserved for K2b `#1923`) or wiring into the router (Part of `#618`).
