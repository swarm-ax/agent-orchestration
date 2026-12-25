---
bump: patch
---

- Added a per-call write guard in the TypeScript slice router (`engine/src/slice-router/wrote.ts`, `wire.ts`) across all shared state write helpers (`plan-catalog/files.ts`, `commands/ledger/store.ts`, `commands/board/snapshot.ts`, `commands/ops/usage-store.ts`, `commands/ops/turn-files.ts`, `commands/landing/forge/state-files.ts`) so a failure after the first state-mutating byte, rename, or unlink stops with an `error:` line, an exact runnable `action:` line, and exit code 1 instead of handing the call back to Python and repeating the write (Part of `#617`).
- Added an atomic once-a-day `note:` on stderr when a pre-write `handler failed` falls back to Python, naming the command and how to pin it to Python, without changing expected defers.
- Added the `parity/no-unguarded-write` lint rule to forbid direct `rename`/`write`/`unlink`/`rm` calls in `engine/src/commands*` outside the marked shared write helpers.
