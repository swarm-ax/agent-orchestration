---
bump: patch
---

- The engine's `board`, `board --full` and `board --plans-dir` now answer on a host with assets when Python would add nothing the engine does not port: no friction or failed rows in the ledger, no recent model events, forge cache, worktree advisory, holds or issue flow. It groups item states by the configured `board.state_prefixes`, and the launcher's variables no longer make it defer. Anything else still runs in Python.
