---
bump: minor
---

- `retro-check --upstream` auto-filing now adopts an open upstream issue that carries the draft's `orch:friction-signature` marker (after the tracking marker, before a title match), holds a new filing when an issue with that signature closed within `preferences.retro.closed_dedup_days` (default 30; reads the local forge cache, ignores unverified entries), and holds a sixth new issue per target and UTC day (`preferences.retro.upstream_new_cap_per_day`, default 5). Adopting an issue never counts against the cap; each hold names `--upstream-issue URL`. Routed ledger rows now record `created` (part of `#608`).
