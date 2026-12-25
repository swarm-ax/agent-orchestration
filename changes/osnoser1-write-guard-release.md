---
bump: patch
---

- Extend the `parity/no-unguarded-write` oxlint rule to `engine/src/plan-catalog/` (exempting only `plan-catalog/files.ts`, which marks writes in `replaceChecked`, and test files) and fail the TypeScript differential harnesses, `must-native`, and twin replay whenever a command defers after a marked state write (Part of `#617`).
