---
bump: patch
---

- `report`, `history`, `ledger-check` and `handback` apply the calling harness's preferences and pool overrides natively and read ledger storage settings from the unscoped assets file (#3403).
- `handback` uses Python's integer bounds and defaults for the early-handback window and limit.
