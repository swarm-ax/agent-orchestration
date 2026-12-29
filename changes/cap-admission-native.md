---
bump: patch
---

- Native `review-round --cap` answers numbered `pr-N` refs at or past the cap, including an existing cap decision, and writes `ref_shadow` on rows that inherit an identity, as Python does. A local plan holds such a ref only when the range overlaps the plan's base (part of #618).
