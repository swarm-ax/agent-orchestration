---
bump: patch
---

- `orch doctor [--json]` asks the running daemon which services it hosts and who owns them (`daemon.fleet.doctor`), read-only, and exits 1 with the next action when no daemon answers.
