---
bump: patch
---

- The native engine now refuses a lock database exactly where Python does (not a regular 0600 file of yours with one link), main file included, and checks it before creating or opening any lock (#618, #3000).
