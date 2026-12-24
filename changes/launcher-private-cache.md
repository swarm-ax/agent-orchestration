---
bump: patch
---

- `orch install` now removes group and world write access itself from a cache folder it owns that is named `agent-orchestration` or lies below one, and hashes the binary again before using it. Folders created under umask 002 (the Ubuntu default) no longer make it refuse with "chmod go-w". Other owners, links and parents such as `~/.cache` are still refused. The command guard now creates its compile cache folders private (0700).
