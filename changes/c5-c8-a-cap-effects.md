---
bump: patch
---

- Gate `VersionObservation.replay()` with `git-effects.ts` before `git merge-tree --write-tree`, deferring effectful or partial replays (drivers, clean/smudge filters, LFS, `merge.renormalize`, divergent attributes, promisor/missing objects including index-only `.gitattributes`) before invocation so hybrid runs never exceed Python's effect count.
- Reorder `movedHold()` to run `VersionObservation.transition()` before `patchFiles()`, isolate `nodePatchId()` with `GIT_FLAGS`/`GIT_ENV`, and reuse `VersionObservation` in `buildPatchHooks()`.
- Replace `Map`/`Set` iterator spreads and `Map` entries-iterator loops in `git-effects.ts` so it compiles and runs under `scriptc` native builds.
