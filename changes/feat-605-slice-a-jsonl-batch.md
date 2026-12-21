---
bump: patch
---

- `orch.py batch [--input FILE|-] [--continue-on-hold] [--json]` runs up to 100 JSONL operations (`check`, `probe`, `classify`, `select`, `dispatch-check`, `scope`, `review-round`, `land-check`, `log`, `item`, `plan`, `board`, `retro-check`) through the same parser, gates and `--idempotency-key` receipts as the single commands (`#605`). It stops at the first hold or failure, skips the rest, exits with that operation's status and ends with its exact `action:` line. `--continue-on-hold` runs them all.
