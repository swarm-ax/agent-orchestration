---
bump: patch
---

- The TypeScript engine reads a large ledger as a stream (`Part of #618`, L2a). `history` (the default listing and `--gates`), the read-only `ledger-check` and the `log --event complete` read-back no longer hand a ledger over 32 MiB back to Python. They defer a row over 1 MiB, or more than 64 Mi characters kept at once. Over a synthetic 320 MiB ledger they run no slower than warm Python and use about 250 MB of memory.
