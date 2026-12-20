---
bump: minor
---

- Add deterministic CI failure classifier (`infra > env > intermittent > defect`), write safety taxonomy (`read | idempotent | once`) that restricts `"idempotent"` retries to intrinsically idempotent HTTP methods or verified deduplication allowlist endpoints and never retries ambiguous once-only writes on `ForgeClient`, and the AST-based `tooling/forge-call-guard.ts` direct-call guard (#610, #1288).
