---
bump: patch
---

- Without `python3` or `scripts/orch.py`, a launcher miss when `AO_ENGINE` selects the engine now starts the shared `install --background` download and polls the verified marker for up to `AO_ENGINE_WAIT_SECONDS` (default `60`), then runs the verified binary. A failed download (`.retry` not yet due) stops the wait early and removes `.told`. Timeout, failure, and blocking gates (`ask`, `off`, `engine: python`, unreadable setting, `AO_OFFLINE`, no `curl` or `wget`, unwritable or unclean cache) exit 1 immediately with one `action:` line; under `ask` the launcher still creates `.asked` when the cache checks pass. The hit path is unchanged.
