---
bump: patch
---

- Align `--merge-from` fix verification with `--resolves` by reusing `_delta_coverage` and `VersionObservation.preserves` in `_verified_merge_fixes` so clean deltas resolving `regression` or `design-gap` targets and verified delta chains (`H1 -> H2 -> H3`, clean or follow-up) carry across target merges while still failing closed on unverified roots, unqualified intermediate deltas, unresolved findings, and non-equivalent targets (#862).
