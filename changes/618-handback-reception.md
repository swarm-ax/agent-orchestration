---
bump: patch
---

- The engine now handles more `handback` calls itself: receipts in adapter JSON or standard input, `~` report and sidecar paths, `--repo` at receipt intake, and `--query` with `--repo`, `--repo-dir` or `--ledger` (refs #618).
- Fix engine receipt intake that printed an unquoted or incomplete `orch.py log` command, ordered the ledger row differently from Python, or recorded an uncleaned `--ref` (refs #618).
