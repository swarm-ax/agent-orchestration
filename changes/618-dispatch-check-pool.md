---
bump: patch
---

- `dispatch-check` now answers natively when a receipt's provider (and observed `--provider`) is not a configured pool in `assets.yaml` (without harness overlays), or matches a configured pool id with different casing, matching Python's `_pool_id` and `_provider_config` behavior with the same stdout, exit code and ledger rows. Provider `aliases` written as a list resolve to their pool; harness-scoped, malformed or ambiguous aliases, harness overlays, avoided models, ungranted emergency models, metered pools and mismatched provider casing still defer to Python (`#618`).
