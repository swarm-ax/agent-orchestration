---
bump: minor
---

- `check --available @file.json` and `probe --available @file.json` now honour explicit `--assets` when hashing providers and skip saving the discovery cache with a `note:` when `--assets` is missing or unreadable (`#1949`, `#618`).
