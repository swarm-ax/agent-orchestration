---
bump: patch
---

- Port the `review-round --from-report` header grammar to TypeScript under `engine/src/commands/review/` (not yet wired into `cli.ts`; the Python command stays authoritative): `VERDICT`, `FINDINGS` class and severity counts, `ITEMS` and `UNEXECUTED` validation with Python's exact error messages, corrected-header examples and the severity advisory, and Python text-mode reading (8192-byte UTF-8 decode chunks, universal newlines, kept BOM). Non-ASCII counts and `UNEXECUTED` items and `~user` paths defer to Python. Differential process tests compare more than 2,700 literal, chunk-boundary and generated reports with the Python oracle (part of `#617`).
