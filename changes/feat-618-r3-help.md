---
bump: patch
---

- On a configured host, the engine answers `log --help`, `dispatch-check --help` and `retro-check --help` (and `-h`) with Python's bytes (`Part of #618`). A terminal or a colour variable, where Python may colour the text, still runs Python.
