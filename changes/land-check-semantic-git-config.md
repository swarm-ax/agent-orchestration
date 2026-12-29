---
bump: patch
---

- Keep the native `land-check` from deferring with "landing inputs changed" when only a `[branch "<name>"]` section of `.git/config` changes, as linked worktrees do.
