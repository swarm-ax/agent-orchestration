---
bump: patch
---
- Port `inheritedRef` in `engine/src/commands/review/review-append.ts` to mirror Python's `_claim`, 64-code-point digest rule, and local filesystem path stripping for legacy rows without `ref_identity` (Part of `#617`, `#618`).
