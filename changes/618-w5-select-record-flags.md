---
bump: patch
---

- The engine's `select` now reads `--ref`, `--repo`, `--repo-dir`, `--run-id` and `--ui`: it answers the argument errors itself and hands every other call with them to Python (`#618`).
