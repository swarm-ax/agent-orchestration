---
bump: patch
---

- The TypeScript review append (`reviewWriter` in `engine/src/commands/review/review-append.ts`) now takes the assets' ledger preferences instead of deferring whenever `preferences.ledger` exists (part of `#617`). The new `engine/src/commands/review/review-storage.ts` reads `preferences.ledger` as a closed list. Keys the append never reads (usage telemetry, repository aliases, retention, the daily report, friction defaults, quota samples) are left as they are. `rotate_bytes` sets where the ledger rotates under the writers' lock, as Python's store does, so a ledger past 2 MB no longer defers. The layout and index keys must hold the values `log` accepts, and every other key, a split layout and a harness overlay of the ledger preferences still defer. `log` shares these checks and keeps deferring on repository aliases.
