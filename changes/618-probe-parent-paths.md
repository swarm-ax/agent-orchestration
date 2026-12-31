---
bump: patch
---

- `probe` and `probe --capabilities` answer natively when `--assets`, `--ledger`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR` or a pool's account folder contains `..`. A `..` that follows a symlink or a missing folder still defers without writing.
