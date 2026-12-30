---
bump: patch
---

- Answer `select --paths` with `--repo-dir` natively when no review target (`--base`, `--head`, or `--final-review`) is passed, matching Python by reading `Review-skip` from the current working checkout policy rather than `--repo-dir`.
