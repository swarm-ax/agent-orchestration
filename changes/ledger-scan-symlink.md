---
bump: patch
---

- Support symlinked decision ledgers and symlinked parent directories natively in `ledger-scan` while pinning the symlink hop chain, resolved path, and target descriptor identity across scan and verify.
- Reject dangling symlinks, symlink loops, non-regular targets, forbidden suffix targets (`.order`, `.rollup*`, `.usage.jsonl`), and mid-scan or pre-lock repoints before any write.
