---
bump: patch
---

- The engine's `item` (updates, `ready`, `handoff`) and `decide` now run on a host that has an assets file: they read `preferences.board.state_prefixes` (custom state words such as a translated set), so `--state`, a new row's first pending word, the blocked word `decide` writes after an answer and the `item ready --json` prefix maps follow the configuration like the Python oracle. Harness overlays, a non-default `plans.state` or thread ID cap, repository `Board` overrides, a gate index beside the ledger (for `decide`) and a state or owner change on a row with a ref (the decision-route scan), completing an item while a ledger sits beside the assets, and state words beyond ASCII and Latin letters still defer to Python.
