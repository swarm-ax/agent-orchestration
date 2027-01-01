---
bump: patch
---

- Stream `history --usage` row by row into accumulators or compact numeric `--last` summaries without retaining raw ledger rows or metric strings, and defer on out-of-range metrics only for surviving rows after `--last` slicing (Refs #618; Part 1 of split from #3643).
