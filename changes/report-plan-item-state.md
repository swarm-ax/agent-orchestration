---
bump: patch
---

- Handle `report --plan --item --state` natively in the TypeScript engine, matching Python's incomplete-flag rejection, item resolution, `orch.py item` action formatting (including preserving the explicit item hint on duplicate events), and fallthrough to stale plan refresh when the item already matches `--state`.
