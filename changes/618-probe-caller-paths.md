---
bump: patch
---

- Resolve native `probe` paths from the caller's working directory and account, including relative paths through symlinks and `..`, while keeping the default ledger, usage cache, and local catalog beside the lexical assets path (#618).
