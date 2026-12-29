---
bump: patch
---

- Wire pure linked-issue edge verification (`engine/src/commands/review/linked-issue-edge.ts`) into production landing review and execution recheck (`engine/src/commands/landing/linked-issue-check.ts`, `engine/src/commands/landing/node-reviews.ts`), failing closed on linked-issue blockers and execution drift with zero writes, and remove `engine/knip.d/linked-issue-edge.json` (Refs `#1716`, `#618`).
