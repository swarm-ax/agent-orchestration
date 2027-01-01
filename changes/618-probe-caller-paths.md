---
bump: patch
---

- Resolve native `probe` paths from the caller's working directory and account once while preserving default sidecars beside the lexical assets path and keeping daemon HTTP and UDS calls with omitted context on the daemon's cwd, environment, and umask (#618).
