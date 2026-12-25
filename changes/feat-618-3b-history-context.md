---
bump: patch
---

- The TypeScript engine now answers `history --role orchestrator --context` natively over single-file and rotated-archive ledgers, streaming ledger lines (matching orchestrator rows and quality events are held in memory) with non-quadratic quality-event joins. `--quality-events` and unmodelled configurations still defer to Python (#618).
