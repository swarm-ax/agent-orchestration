---
bump: patch
---

- Record bounded `err_class` (error constructor name, or `NonError`) and safe errno-style `err_code` (`/^[A-Z0-9_]{1,32}$/`) on `handler failed` rows in `engine-calls-*.jsonl`, never messages, paths, arguments, or stack traces.
