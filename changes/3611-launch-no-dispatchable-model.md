---
bump: patch
---

- Native `launch` now matches Python on `no-dispatchable-model` (including the 17/33 dash-prefixed unreadable `approved_emergency.until` shapes and capacity-backoff holds) and `no-offers` refusals: it prints the candidate/grant skip notes (`note: emergency, skipped: ...`, `note: capacity backoff ...`), removes stale generated payloads, records the `launch` gate row and `.gates.json` input digest (reusing the capacity-overlaid `providers` view when a cooldown applies), and exits with Python's status (`3` or `2`). Compact unreadable approval dates (`16/33`) and unported harness allowlists continue to defer cleanly to Python with no writes (Part of #3611, #618).
