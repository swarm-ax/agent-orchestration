---
bump: patch
---
- Release `select` to the native engine by default via `RELEASED` in `orch-launcher.sh` (delete `select` from `RELEASED`, set `preferences.runtime.slice_overrides: {select: python}`, or export `AO_ENGINE=python` to roll back). Evidence (G1): 15 real-host cases, weight 842, 0 defers, 0 semantic divergences; gaps 1–4 close separately before queueing (Part of `#618`).
