---
bump: patch
---

- Native `dispatch-check --final-review --observed` reports a missing worker turn directly without deferring to Python for unbound final-review receipts while leaving mismatches, bound slots, and missing cap decisions to Python (Part of #618).
