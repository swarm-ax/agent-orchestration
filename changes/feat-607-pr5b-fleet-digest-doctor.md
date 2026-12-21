---
bump: patch
---

- The daemon adds `daemon.fleet.digest`, `daemon.fleet.doctor` and `daemon.fleet.schedule` (`#607`). The digest is scoped, deduplicated and transition-only. It lists at most `AO_FLEET_OWNER_DIGEST_DAILY_CAP` (default 5) items per UTC day plus every policy reuse, and non-breaking releases never produce a push notice. The doctor reports `service`, `ownerWorktree`, `pid`, `reusable` and `recommendedAction` (`reuse`, `stop-with-runtime` or `ask-user`) read-only. Schedule jitter is derived from the key. The observer budget now defaults to 136 burst at 16 req/s, so 100 cold repos finish within 5 s; override with `AO_FLEET_OBSERVER_CAPACITY` and `AO_FLEET_OBSERVER_MAX_RATE`, or turn the observer and the digest off independently with `AO_FLEET_OBSERVER=off` and `AO_FLEET_DIGEST=off`.
