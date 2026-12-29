---
bump: patch
---

- Native `select` shares one wait budget across the reviews, gates, and ledger writer locks. Contention reports the lock path, holder details when available, and the command to rerun (#618).
