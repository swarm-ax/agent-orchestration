---
bump: patch
---

- Preserve archived and rolled-up ledger rows in shadow routing when the active ledger file is absent, and create an empty `0600` active file during Python ledger rotation to match the native engine (#3561, #618).
