---
bump: patch
---

- Port the `land-check` High risk path check and stale-target check to TypeScript under `engine/src/commands/landing/` (not yet wired into `cli.ts`; the Python command stays authoritative): the target policy's High risk rules over the committed diff, the wait-checks deadline, the ancestry of the target tip, the merged-result check, the cap and branch-update recoveries, and the deferred fetch and review-plan reminders. Git reads go through the `Git` port and the merged-result runner through the new `MergedResultCheck` port. A differential process test compares about 3,090 operations with the Python oracle (part of `#617`).
