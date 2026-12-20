---
bump: minor
---

- Add deterministic CI failure classifier (`infra > env > intermittent > defect`), write safety taxonomy (`read | idempotent | once`) with no-retry enforcement for ambiguous once-only writes on `ForgeClient`, and the `tooling/forge-call-guard.ts` direct-call guard (#610).
