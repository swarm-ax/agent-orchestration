---
bump: patch
---

- Preserve archived and rolled-up ledger rows in shadow routing when the active ledger file is absent, and create an empty active file (mode `0666` masked by `umask`) during Python ledger rotation to match the native engine (#3561, #618).
