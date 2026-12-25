---
bump: patch
---
- Skip retaining `usage` rows in `LedgerSnapshot.ensure_loaded` while preserving line-by-line JSON validation, physical `pos` numbering, and `strict`/`validate` error behaviour for `land-check` and `review-round`.
- Derive the request position in `project_ledger_scope` from the maximum physical row position (`max(pos) + 1`) rather than `len(indexed_rows)`, keeping D1(a) live preflight shorthand bindings accurate when `usage` rows or blank lines precede decision rows.
