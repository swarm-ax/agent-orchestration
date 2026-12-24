---
bump: patch
---

- `shadow-counts.ts` counts `handler failed` apart from other engine defers, per form and in one total line for every command, so a broken engine does not look like missing evidence (`#618`).
