---
bump: patch
---

- Stream `history --usage` row by row into accumulators (or compact `--last` summaries) instead of retaining raw ledger rows in memory, and answer read-only past unapproved fast service-tier notes in `history` and `history --usage` when every affected thread already has an `unapproved-fast-tier` friction row or `usage.flag_unapproved_fast` is false (Refs #618).
