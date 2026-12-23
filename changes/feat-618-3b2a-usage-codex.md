---
bump: patch
---

- The engine answers a plain bulk `usage --from codex --sessions DIR` capture itself (Part of #618, AC-15); `t3` captures and unusual inputs still run in Python. Bulk captures now defer on an empty `--sessions` and on `~`, `..` or trailing-slash path flags and home variables.
