---
bump: minor
---

- Resolve reviewer and implementer models by canonical catalog IDs, explicit aliases, and declared namespaces so mis-familied aliases, underscore variants, and namespace duplicates cannot satisfy independent review.
- Store verbatim catalog IDs in dispatch receipts while accepting unique legacy `norm()`-rewritten IDs when reading historical receipts, check fallback `norm()` collisions in shared `resolve_implementer` priority order (stopping at the first matching spelling), keep `handback` `dispatch-check` matching case-insensitive for tagged IDs, and name the next `land-check` command on attestation holds.
- Print `catalog_id=` on `select` dispatch lines when the offered spelling differs from the catalog ID, strip `@ effort` and dispatch pool prefixes on `review-round --implementer`, and warn on near-miss `class:auto-activating` spellings in `policy --check`.
