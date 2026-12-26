---
bump: patch
---

- Retry busy or locked WAL transitions on a fresh SQLite connection when concurrent processes open a state store or plan catalog (Part of #2180).
