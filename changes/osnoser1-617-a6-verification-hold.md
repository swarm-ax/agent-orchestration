---
bump: patch
---

- The TypeScript `review-round` now holds a recorded row's unexecuted items for their required verification instead of handing the command back to Python (part of `#617`). It is not yet wired into `cli.ts`. `verificationAction` (`engine/src/commands/review/verification-hold.ts`) renders the action of `orch_review_verification.hold` for the round's own row: the `select` command for a reviewer outside the implementer's family, the fix command and, for a ranged row, the owner's waiver entry. The round records the gate's hold, prints the action and returns 3. A written row renders its action before the write, so a row the port cannot render as Python would still hands the command back with the ledger and the output untouched. Such a row has items that are not strings, a non-string implementer or range end, or options without `allow_authorized_exception`. A replayed row renders after its turn, which wrote nothing.
