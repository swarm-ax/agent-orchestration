---
bump: patch
---

- Handle approval deadlines with second-resolution offsets or X separators and years 0001 through 9999 in native `probe`. Preserve invalid next-reset grants with an empty baseline or a timezone-free backstop without activating them. Defer version-dependent approval timestamps to Python before sampling.
