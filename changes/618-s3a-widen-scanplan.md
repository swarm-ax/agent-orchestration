---
bump: patch
---

- Widen `scanPlan` (read-only plan search) to set aside BMP math symbols (`\p{Sm}`), BMP caseless letters (`\p{Lo}`), and BMP decimal digits (`\p{Nd}`) before the `opaqueText` check, matching Python's `\w`/`\s`/`\d`, `casefold()`, `strip()`, and `splitlines()` semantics while keeping `viewPlan` and ignore-case/line-separator gaps strict (Part of `#618`).
