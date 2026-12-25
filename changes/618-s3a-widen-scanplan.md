---
bump: patch
---

- Widen `scanPlan` (read-only plan search) to set aside BMP math symbols (`\p{Sm}`), BMP decimal digits (`\p{Nd}`), and BMP caseless letters (`\p{Lo}`) assigned up to Unicode 13 before the `opaqueText` check, matching Python's `\w`/`\s`/`\d`, `casefold()`, `strip()`, and `splitlines()` semantics across Python 3.10+ while keeping `viewPlan`, ignore-case/line-separator gaps, and post-Unicode-13 additions strict (Part of `#618`).
