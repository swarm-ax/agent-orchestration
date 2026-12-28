---
bump: patch
---

- Native `review-round` reuses cached ledger archives and prepares review and cap decisions before taking the reviews lock. It reports cumulative lock wait and stops with an action and no ledger writes if the 30-second wait budget runs out (#618).
