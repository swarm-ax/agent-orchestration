---
bump: patch
---
- Harden `engine/src/commands/review/tail-guard.ts` (`createInvalidates` / `isRelevantRow`) to match normalized ref keys across any repository and substring containment when the target is not strictly numeric (Part of #617).
- Add fail-closed guards for `legacy_item_refs`, amendment/parent-witness fields (`parent_row_id`, `amendment_of`, `amends`, `parent_digest`, `parent_conflict`), empty or unresolved `targetRepos`, `%` escapes in target or row refs, `review_run`, and `row.resolves` (including malformed non-string entries).
