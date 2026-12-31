---
bump: patch
---

- Native `select` reads `--catalog` and `--plans-dir` instead of handing those calls to Python. A catalog it cannot load, a review range (`--base`, `--head` or `--final-review`), a hold that would repeat `--catalog`, and a `--plans-dir` combined with `--plan` or an override still go to Python (Part of #618).
