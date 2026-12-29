---
bump: patch
---

- The engine's `review-round` now records `paths`, the files changed in the reviewed range (sorted, at most 64), on a round with blocking findings, so launch briefs can warn about recently affected paths (#618).
