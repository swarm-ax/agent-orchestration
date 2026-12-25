---
bump: patch
---

- Unset `AO_NATIVE` when `orch-launcher.sh` execs `scripts/engine.mjs` on the `AO_ENGINE=ts` + `AO_NATIVE=0` (`_AO_NODE_REASON=disabled`) route so the Node bundle answers TypeScript commands directly instead of deferring to Python unless `preferences.runtime.native: false` (engine follow-up, #618); `AO_NATIVE=0` still disables native binaries in the launcher and stays intact on the launcher's own Python fallbacks (bundle absent or Node < 26), while the bundle and any Python child it spawns see `AO_NATIVE` unset until an engine-side follow-up handles `_AO_NODE_REASON=disabled` (`#618`).
