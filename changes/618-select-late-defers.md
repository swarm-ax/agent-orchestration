---
bump: patch
---

- The engine's reviewer `select` reads the ledger faster (rows it drops are only checked for being JSON) and decides the ref form, checkout, repository, plan pause and local-plan holds before reading the ledger whole, so a call it leaves to Python costs less (`#618`).
