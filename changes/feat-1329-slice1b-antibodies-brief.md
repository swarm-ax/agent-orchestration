---
bump: patch
---

- Wire `selectPathAntibodies` into `engine/src/brief.ts` via optional `antibodies` and `nowMs` fields on `BriefRequest`, emitting `PATH ANTIBODIES:` in Zone B (right after `PATHS:`) only when matching antibodies exist and registering it in `generatedFields` (Part of #1329).
