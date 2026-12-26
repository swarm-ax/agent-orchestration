---
bump: patch
---
- Read CRLF rows and check CRLF appends natively through the shared ledger readers, governance and selection scans of active and rotated ledgers, and review tail guards. Preserve UTF-8 BOM validation and defer bare carriage returns to Python.
