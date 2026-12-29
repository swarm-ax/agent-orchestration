---
bump: patch
---
- Release `select` to the native engine by default via `RELEASED` in `orch-launcher.sh` (delete `select` from `RELEASED`, set `preferences.runtime.slice_overrides: {select: python}`, or export `AO_ENGINE=python` to roll back). Evidence (G1): 15 real-host cases, weight 842, 0 defers, 0 semantic divergences; cutover design §10.14 G1 gaps 1–5 and the deterministic compiled-binary admission check (7/7) are closed and approved (Architect #131 GO) (Part of `#618`).
