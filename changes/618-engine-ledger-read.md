---
bump: patch
---

- The engine reads a large ledger in under a second where it took about 11 s natively: it reads each line's `event` value once instead of searching every event name, stops sending timestamps down the slow JSON path, and `log` asks only for `select` and `complete` rows (`#618`).
