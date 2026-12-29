---
bump: patch
---

- Comment out the three retired preference keys (`evidence_store`, `ledger.session_export_skip_ratio`, `review.repo_transfers`) in `assets.example.yaml` using the legacy-default format so fresh copies no longer emit retirement warnings, and update the pinned `EXAMPLE_SHA` and ops check tests.
