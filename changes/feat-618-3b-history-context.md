---
bump: patch
---

- The TypeScript engine now answers `history --role orchestrator --context` natively over single-file and rotated-archive ledgers, streaming with bounded memory and non-quadratic quality-event joins. `--quality-events` and unmodelled configurations still defer to Python (#618).
