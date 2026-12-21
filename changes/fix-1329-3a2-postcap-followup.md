---
bump: patch
---

- Allow `post_cap_fix_review: once` corrected final reviews to land when all projected findings are in `after_cap_nonblocking` (`follow-up`, `accepted-risk`), while still aborting to `close-and-redesign` for blocking classes, mixed findings, `regression` / `design-gap`, unclassified findings, or `unexecuted` checks (Part of #1329).
