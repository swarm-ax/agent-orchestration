---
bump: patch
---

- The engine now answers an `item --state` change into a blocked or needs-owner state: it reads the ledger beside the assets for a friction or failure row on the row's ID or Ref since the row was last unblocked, and prints the same `advisory:` line as `orch.py` (the `advisory` key under `--json`) when none is logged. A ledger repository written with a path beside `ledger.repo_aliases`, a time with a fraction or not written as text, and rotated ledger segments still go to Python (`#617`).
