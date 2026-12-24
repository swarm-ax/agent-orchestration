---
bump: patch
---

- When `AO_ENGINE` selects the engine and no verified binary matches the skill's pin, `scripts/orch` now answers the call on Python at once and starts one detached background install of the pinned engine. It starts nothing and prints nothing with `AO_OFFLINE` set, without `curl` or `wget`, or when the cache folder is not writable. Many calls at once cause one download; a failed one is not tried again for 10 minutes, then 1 hour, and one later call prints one `action:` line per version and host. `sh scripts/orch install` ignores that wait. `orch board` reads the outcome from `native.health.json`, which now also accepts `engine: python`.
