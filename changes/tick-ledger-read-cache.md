---
bump: patch
---

- Cache reduced per-archive tier summaries in `engine/src/host/ledger-cache.ts` and `tick-runs.ts` using a raw-buffer scanner, persisting only on a final native `tick` answer after re-checking layout stability; defer `--from codex` with listings before loading assets (Part of #618).
