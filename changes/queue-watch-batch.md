---
bump: patch
---

- Batch ready queue-watch notices into one bounded message per thread, with each notice retaining its own fact key, delivery record, and retry state.
