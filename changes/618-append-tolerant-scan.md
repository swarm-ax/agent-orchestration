---
bump: patch
---

- `select` and `dispatch-check` keep reading when another command appends to the ledger mid-read. Rows that can change the decision still make them read again, and a torn row, truncation, replacement or rotation still stops the read.
- A retry of `select` or `dispatch-check` reuses the summaries of unchanged ledger archives instead of reading them again.
- Checks made under the reviews lock no longer hash an active ledger over 2 MiB in full.
