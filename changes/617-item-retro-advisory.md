---
bump: patch
---

- The engine now answers an `item --state` change that completes a row beside a ledger: it reads the ledger's retro, friction and filing rows and prints the same retro advisory as `orch.py` (an `advisory:` line, or the `advisory` key under `--json`). A close beside dispatch receipts, or into a blocked state, still goes to Python (`#617`).
