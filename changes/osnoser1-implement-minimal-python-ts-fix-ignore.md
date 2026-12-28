---
bump: patch
---

- Skip `usage` and `quota-sample` telemetry rows in identity shadow comparison and admission, so a repository-less `#N` row no longer adds a `ref_shadow` advisory or an engine defer.
