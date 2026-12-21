---
bump: patch
---

- Require relevant substantive delta evidence when a `--delta-from` review resolves a blocking finding that predates a merge, holding non-empty post-merge deltas with only unrelated file edits, whitespace-only edits, file-mode-only edits, or add-then-revert changes as well as deltas spanning an unreviewed merge, and guiding recovery through missing `--merge-from` review(s) and a full review of the current range while keeping ordinary linear deltas and post-merge findings unaffected (#873).
