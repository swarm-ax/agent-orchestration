---
bump: patch
---

- Wire the ledger archive summary cache (`engine/src/host/ledger-cache.ts`) into native reviewer `select` (`strict: true`, retained-size cap across archives plus active file, open-active-first with layout stability re-check, and persist only on native final answers; Part of #618).
