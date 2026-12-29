---
bump: patch
---

- Stream only landing-relevant ledger events in `review-round --land` precheck and release review-phase archive memos before `land-check`, cutting peak native RSS on large archived ledgers from ~3.9 GiB to under 1 GiB.
