---
bump: patch
---

- Handle alternate ISO approval deadlines and years 0001 through 9999 in native `probe`. Preserve invalid next-reset grants with an empty baseline or a timezone-free backstop without activating them.
