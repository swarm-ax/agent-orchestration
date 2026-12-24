---
bump: patch
---

- The TypeScript engine now answers `check` on a host with a `catalog.local.yaml` beside its assets file (`Part of #617`, `Part of #618`): it merges added and overridden models and aliases as Python does, and prints the lineage notes and the count of local entries excluded from same-family review. Local `quirks` or `refusal_patterns`, and any catalog Python reports another error or warning about, still defer to Python.
