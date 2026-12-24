---
bump: patch
---

- The engine now answers the `dispatch-check --selection` refusals for an unusable run ID, a missing or duplicate receipt, an invalid receipt and an expired one on a host with a rotated ledger and with plans, including linked ones. A plan whose pause record could hold the ref still leaves the call to Python, and so does every accepted receipt (#618).
