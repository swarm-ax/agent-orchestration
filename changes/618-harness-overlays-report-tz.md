---
bump: patch
---

- `report`, `history`, `ledger-check` and `handback` read a `harnesses:` section natively, with the calling harness's preferences and pool overrides; ledger storage settings stay the unscoped file's (part of #618).
- `report` stamps its row in the caller's time zone natively instead of handing non-UTC zones to Python.
- `handback` reads the early-handback window and limit as Python does: a value of another kind takes the default.
