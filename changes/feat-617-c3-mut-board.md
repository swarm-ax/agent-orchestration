---
bump: patch
---

- Extend the TypeScript `board`, `tick` and `snapshot` module under `engine/src/commands/board/` (`#617` Slice C3) from refusal paths to real state. `snapshot --from t3` now adapts non-empty T3 listings exactly as the oracle does (status and outcome mapping, freshest observation per conversation, invalid and duplicate row notes, listing coverage across pages) and prints the normalized JSON or writes it atomically to `--out` (private temp file beside the target, then a rename). `tick --snapshot` and `tick --from t3` read real conversation snapshots and listings and decide the oracle's argument and state errors. Input reads are now no-follow, non-blocking and bounded. A plans folder that exists, Codex rollouts, `board` over real plans and every other state-writing path still return `defer` so the Python oracle runs (they take file locks and write tick, nudge and version state). No command routes to the module yet, so behavior does not change.
