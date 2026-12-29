---
bump: patch
---

- Accept `--worker-run` and `--state` in native `item --dispatch`, matching Python validation and receipt guard refusals before delegating prepared-dispatch recording, and defer non-`EACCES`/`EPERM` `ErrnoException` codes in `item --complete-event` instead of throwing an uncaught handler error.
