---
bump: patch
---

- Native `dispatch-check --expected` leaves a forge ref to Python when the ledger has both `implementation` and `review-round` rows that can belong to a local plan, and a receipt check reloads when either appears during the call, so neither writes an `ok` over a local plan's hold (#3388).
