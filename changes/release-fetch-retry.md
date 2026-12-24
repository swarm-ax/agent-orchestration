---
bump: patch
---

- `release --publish` retries `git fetch` up to four times when it fails with `incorrect old value provided`, the ref-lock race that fetches from other worktrees of the same repository cause. Any other fetch failure still stops it at once.
