---
bump: patch
---
- Skip retaining `usage` rows in `LedgerSnapshot.ensure_loaded` while preserving line-by-line JSON validation, `pos` numbering, and `strict`/`validate` error behaviour for `land-check` and `review-round`.
