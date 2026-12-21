---
bump: minor
---

- `plan close` now prints non-blocking `advisory:` lines for what the close just settled: non-done rows it marked done (not when `--outcome dropped`), pending dispatch receipts it retired, and done rows whose cached forge refs are still open (local cache only, no forge call). Each names the exact next command (part of `#1260`).
