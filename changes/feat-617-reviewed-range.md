---
bump: patch
---

- Add `reviewedRange` to `engine/src/commands/review/`, the TypeScript port of `reviewed_range` (`orch_review_inputs.py`) for a review row given `--base` (`Part of #617`). It checks both ends as full commit SHAs, resolves the base to the merge base, checks `--delta-from`, the evidence pointers and the dirty state, and reads git through `checkoutGit`. A tree SHA as the head, a base the target cannot verify and an evidence value that is not a pointer stay with Python. Nothing calls it yet.
