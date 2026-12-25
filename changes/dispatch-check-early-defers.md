---
bump: patch
---

- Defer `dispatch-check` `--observed`, `--resumed`, non-ASCII/unprintable observation values, non-default `--service-tier`, `review.repo_transfers`, and `dispatch.verify != "check"` before reading plans or scanning the ledger/archives, and stream-filter `receiptEntries` by `run_id === selection` so historical receipts are not retained in memory (Part of #618).
