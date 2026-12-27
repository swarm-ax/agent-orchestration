---
bump: patch
---

- Run Git without a deadline in native final-review dispatch checks. Reject unsafe SQLite lock sidecars before creating a missing reviews lock so Python can take over without a partial write. Part of #618.
