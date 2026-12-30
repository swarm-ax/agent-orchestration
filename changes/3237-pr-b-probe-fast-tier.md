---
bump: patch
---
- **probe**: port fast-tier detection and `approved_fast` parity (`#3237` PR B) with strict small-grammar TOML validation (deferring outside it), Unicode `isprintable()` / `casefold()`, 10-item truncation with `--full`, clean handling of malformed `until` / extra fields, and clean deferral on reset-bound and non-canonical ISO deadlines.
