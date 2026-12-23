---
bump: patch
---

- The engine reads large ledgers faster: the native binary's per-row JSON reader no longer scans each row with a regex, and `history --gates` parses only rows that may be gate rows. The row reader is now `engine/src/host/ledger.ts`.
