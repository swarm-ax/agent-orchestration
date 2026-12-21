---
bump: patch
---

- Align `--merge-from` fix verification with `--resolves` by reusing `_delta_coverage` and `VersionObservation.preserves` in `_verified_merge_fixes` so clean deltas resolving `regression` or `design-gap` targets and verified delta chains (`H1 -> H2 -> H3`, clean or follow-up) carry across target merges while still failing closed on unverified roots, unqualified intermediate deltas, unresolved findings, and non-equivalent targets, and skip qualifying reviews outside `relevant` (or recorded after the delta link that consumes their range) so conflicting `scope` author receipts on discarded branches or late patch-equivalent reviews do not block `land-check` (#862, #1337).
