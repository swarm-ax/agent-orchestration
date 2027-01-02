---
bump: patch
---
- No orchestrator-facing changes. Unify `locateItem` and `namesPlan` in `engine/src/commands/plans/plan-file.ts` on a shared Python-matching path resolver mirroring `os.path.exists` and `os.path.realpath(..., strict=False)`.
