---
bump: patch
---

- Fix `orch hook stop` in the native engine, which always answered `{}` because the snapshot command failed before it started; `--status` now also counts internal errors.
