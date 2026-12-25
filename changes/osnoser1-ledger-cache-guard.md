---
bump: patch
---

- Add a 2-second racy-stat guard (with injectable `nowNs` clock) to `engine/src/host/ledger-cache.ts` so entries whose newest `mtimeNs`/`ctimeNs` is within 2 s of `now` are neither trusted nor saved, and require `strict: true` at both compile time and runtime (Part of #618).
