---
bump: patch
---

- Native `scope` bounds lock waits, checks the ledger path and all segments before writing, and rereads changed history under the reviews lock (#618, #2018).
