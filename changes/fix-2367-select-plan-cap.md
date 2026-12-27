---
bump: patch
---
- `select` and `defer` with `--plan` no longer crash when more independent items are ready than the output cap; the list is capped with its "more" line. Fixes #2367.
