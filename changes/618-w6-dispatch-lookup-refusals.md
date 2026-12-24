---
bump: patch
---

- The engine now answers the `dispatch-check --selection` refusals for an unusable run ID, a missing or duplicate receipt, an invalid receipt and an expired one on a host with a rotated ledger and with plans, including linked ones. A paused or unreadable plan still leaves the call to Python, and so does every accepted receipt (#618).
