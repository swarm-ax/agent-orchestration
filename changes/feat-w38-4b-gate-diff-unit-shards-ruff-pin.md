---
bump: patch
---

- Skip advisory gate replay when only recognized unrelated files have changed.
- Narrow pull request unit selection for engine, configuration, and release fragment changes.
- Group Ruff-dependent unit cases on the first shard so CI installs Ruff once.
