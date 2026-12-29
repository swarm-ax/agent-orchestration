---
bump: patch
---

- Handle review correction and range update holds natively in `select` (Part of #618), preserving `--assets` and `--repo-dir` and failing closed on unsupported range updates, falsy disabled `cap_v1` rows, and overrides.
