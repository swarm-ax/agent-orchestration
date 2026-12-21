---
bump: patch
---

- The daemon adds `daemon.fleet.capacity.claim`, `.release` and `.status` (`#607`): per-repository claim slots (default `AO_FLEET_CAPACITY_PER_REPO=4`) sized by measured forge contention, shared fairly between agents and served oldest-waiter-first. Every forge answer the daemon's observer gets counts once per HTTP request, whichever calls or keys share it: a 429 halves the repository's slots (never below 1) and any other answer adds one back (never above the default). Cache hits and other errors change nothing. Claims lease for `AO_FLEET_CAPACITY_LEASE_MS` (default 600000) and a waiter keeps its place for `AO_FLEET_CAPACITY_WAIT_MS` (default 60000) between retries. `AO_FLEET_CAPACITY=off` grants every claim unmanaged, independently of the observer switch.
