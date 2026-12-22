---
bump: patch
---

- Add `bin/orch`, a POSIX launcher, and the native engine installer under `engine/src/installer/` (`Part of #618`). The launcher runs the verified binary in `<cache>/current/orch`; when there is none, or `AO_ENGINE=node`, `AO_ENGINE=python` or `AO_NATIVE=0` asks for it, it prints the reason and runs the TypeScript CLI on Node 26+. The installer checks the pinned SHA-256 and `source_tree`, writes its marker last, moves `current` atomically and keeps the active release, the 2 most recent others and any release under 24 hours old. No engine release is published yet, so existing commands do not use either one. `AO_BIN_CACHE_DIR` replaces the cache directory.
