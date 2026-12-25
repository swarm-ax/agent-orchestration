---
bump: patch
---

- Add Lock K (`assetsLockPath` with long-path hashing via `lockFilePath`, 15 s fixed wait, and no new environment variable) and the checked atomic write transaction (`editAssetsTransaction`) for `assets.yaml` under `engine/src/commands/assets/`, resolving symlinks, staging mode `0600` temp files, retrying up to 3 times on outside writes, and sweeping stale `.orch-*` temp files (Part of `#618`).
