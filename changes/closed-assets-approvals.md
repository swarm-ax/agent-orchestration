---
bump: patch
---

- Share `service_tier`, `approved_emergency`, and `approved_fast` validation rules between main validation (`check-data.ts` / `check-prefs.ts`), the closed assets reader (`assets-shape.ts`), and select refusal checks (`quiet-assets.ts`). Keep default `quiet-assets` and `plainPool` strict, and defer unmodelled or non-portable approval inputs before any effect.
