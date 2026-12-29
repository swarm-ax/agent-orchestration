---
bump: patch
---

- Handle non-`ok` implementer quota statuses natively in `select` (removing the `implementer quota status` defer in `reviewer-rank.ts`) and include `, status <value>` in `select-implementer.ts` fallback notes to match Python (#618).
