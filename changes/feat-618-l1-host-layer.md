---
bump: patch
---

- Added the read-only host layer of the TypeScript engine (`#618`): assets with both alias kinds, harness detection and a bounded non-ASCII text rule. `item ready` now answers a real host's plan (non-ASCII assets and plans, harness thread variables, a bare plan name, pause records and open dispatch requests), and `item handoff` answers one without pauses or open requests. Writes keep their previous guards.
