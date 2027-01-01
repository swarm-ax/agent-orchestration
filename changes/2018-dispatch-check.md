---
bump: patch
---

- Read the ledger for `dispatch-check --selection` before taking the reviews lock. The lock now covers only the rechecks, the decision and the binding.
