---
bump: patch
---

- The daemon's own modules (`daemon.ts`, `daemon-http.ts`, `daemon-pool.ts`) no longer contain code that `scriptc` 0.5.2 cannot compile (`#624`). Behaviour does not change. The remaining blockers under `daemon.ts` are in `daemon-runtime-services.ts` (2, caused by the `Singleflight` and `BurstShaper` types), `singleflight/`, `fleet/`, `state-store/` and `mcp/`.
