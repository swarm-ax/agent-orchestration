---
bump: patch
---

- The engine's `item` (updates, `ready`, `handoff`) and `decide` now run on a host whose assets file is plain ASCII: they read `preferences.board.state_prefixes` (custom state words), so `--state`, a new row's first pending word, the blocked word `decide` writes and the `item ready --json` prefix maps follow the configuration like the Python oracle. Non-ASCII assets, harness overlays, a non-default `plans.state` or thread ID cap, repository `Board` overrides, a gate index beside the ledger (for `decide`), any ledger file beside the assets when an item completes, and a state or owner change on a row with a ref still defer to Python.
