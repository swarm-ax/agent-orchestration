---
bump: patch
---

- Add strict small-grammar Codex TOML reader (`engine/src/commands/assets/probe-toml.ts`) and wire it into `hasFastTierDefault` in `probe-accounts.ts` (part of #3237).
- Defer any assignment directly under `[profiles]`, record implicit ancestor header prefixes in `definedTables` to catch overwrites, and trim only ASCII space and tab so non-ASCII whitespace defers cleanly to Python.
