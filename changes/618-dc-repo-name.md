---
bump: patch
---
- Handle `dispatch-check --repo-name` natively when `--selection` is present and the named repository (or alias) matches the receipt, deferring mismatches, shadowed ledgers, shorthand receipts, and non-selection forms to Python.
