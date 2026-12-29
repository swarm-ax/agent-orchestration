---
bump: patch
---

- Treat gate index write/unlink failures after the ledger row append (and `review-round` index lock creation failures after its row is written) as telemetry warnings instead of exiting 1 without an `action:` line (Part of #618, #2876).
