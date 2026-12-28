---
bump: patch
---

- Writers of `.forge-states.json` in Python and the engine now take one SQLite lock, `<cache>.lock.sqlite`, and `board --publish` refuses that file and its sidecars.
