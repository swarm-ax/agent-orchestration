---
bump: patch
---

- Handle `NO_CANDIDATE` and `OUTSIDE_NO_LOCALITY` rows natively in `scope` across all events (including `review-cap`, `dispatch-check`, `select-receipt`, `implementation`, and `review-round`), `unverified` rows with empty `item_id`, `linked_issues: null`, 64-character foreign refs, and mixed GitHub/non-GitHub remotes while keeping locality, `ctx.locked`, control-flag, `MOVE_HOLD`, cohort, and advisory-emitting rows deferred.
