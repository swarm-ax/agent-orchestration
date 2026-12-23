---
bump: patch
---

- The TypeScript engine reads the ledger through one streaming reader (`engine/src/commands/ledger/reader.ts`, `Part of #618`, L2a) whose memory does not grow with the ledger and that can filter rows by event and ref while reading. `history` (the default listing and `--gates`), the read-only `ledger-check` and the `log --event complete` read-back no longer hand a ledger over 32 MiB back to Python. They defer when more than 64 Mi characters would be kept at once. Over a synthetic 320 MiB ledger their warm wall time is at or below Python's.
