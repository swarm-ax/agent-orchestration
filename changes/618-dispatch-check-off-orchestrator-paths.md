---
bump: patch
---

- Native `dispatch-check` answers without Python in three more cases: `preferences.dispatch.verify: off` with no `models.avoid` entry, an orchestrator receipt without `#` shorthand, and a `~` left in `--assets`/`--catalog` or a `--repo-dir` that is a subdirectory or a symlink of the checkout (Part of #618).
