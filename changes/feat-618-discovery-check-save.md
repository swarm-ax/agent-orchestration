---
bump: minor
---

- `check --available @file.json` now saves the discovery cache after Python validation succeeds (keeping `--previous-discovery` read-only and never holding), honours explicit `--assets` when hashing providers, and emits a `note:` whenever saving is skipped (`#1949`, `#618`).
