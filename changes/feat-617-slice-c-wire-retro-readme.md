---
bump: patch
---

- Wire `retro-check --upstream` into the Slice C dispatcher (part of `#617`). `dispatchSliceC` now runs `runRetroUpstream` from `commands/retro` for `retro-check` and `backlog`, so the quiet-sandbox routing of `#1528` is decided in TypeScript with the same invariants: the router decides first, a `handled` result (also exit 1 after the retro lock is taken) is final and never becomes a `defer`, and `route.env` `TZ` and `PATH` reach the handler as given. `slice-c.process.test.ts` replays `plan close` (native, `#1532`) and `retro-check --upstream` (refusal, owner-approval hold, `--upstream-issue` defer) next to the real `orch.py`. `slice-router/README.md` now matches `main`: `plan close` is `full parity (mutating)`, the fixed `0300` known gap is gone, `retro-check --upstream` has its row, `friction --ref` must be a plain ref, and `revert` reads no ledger rows.
