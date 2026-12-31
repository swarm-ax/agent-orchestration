---
bump: patch
---

- Native `dispatch-check --expected` leaves a forge ref to Python when the ledger has both `implementation` and `review-round` rows, and a receipt check reloads when either row appears during the call, so neither writes an `ok` over a local plan's hold (#3388).
