---
bump: patch
---

- Land queue `enqueue` now says to keep the PR watch until the pull merges or closes, and offers `cli.ts wait` only where no PR watch exists, so an ejection wakes the owner (Part of #1580).
