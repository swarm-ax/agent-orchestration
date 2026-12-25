---
bump: patch
---
- Add real Node land-check adapter, admission, queue, status, one-call, finish, and merge-chain ports (`entry-p9a.ts`, Part of #617), keeping a minimal `IdentityRouter` core without `evidence_store` or the heavy identity layer.
- Hold post-launch `gh` process failures as `LandingRetry` with the launch hook firing strictly after launching `gh` (F1), and warn and return `"queued"` when `atomicText` defers after a successful queue (F3).
- Provide `nodeLandingPrecheck` (Check #62 pre-`MKDIR`/pre-`LOCKFILE` Defer guard) and `createRevalidatedChainState` for `appendMergeChainChecked`.
