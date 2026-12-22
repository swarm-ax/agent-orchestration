---
bump: patch
---

- Promote all 20 `SLICE_C_COMMANDS` into the native binary via `engine/src/slice-router/slice-c-native.ts` re-exporting `slice-c.ts`, add `isSliceC`, clear Slice C/ledger `SC6001`/`SC6014` divergence warnings in `slice-router/` and `commands/ledger/entry.ts`, and update `slice-c-native.test.ts` and `engine/src/slice-router/README.md` (Part of #618, Part of #617).
