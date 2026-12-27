---
bump: patch
---
- `select` with a long-history `--ref` no longer reclassifies the whole ledger for every matching row, and a call that is already going to refuse for changed evidence does not project again while holding the ledger locks. Fixes #2347.
