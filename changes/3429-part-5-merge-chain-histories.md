---
bump: patch
---

- Native `land-check` now verifies automatic merge chains, records `merge-review-chain` rows with their `ref_identity`, and holds non-chainable or conflict-resolved merges identically to Python (#3429).
