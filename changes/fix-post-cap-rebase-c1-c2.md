---
bump: patch
---

- Persist bound post-cap rebase rejections (`full_rebase: true`, `cap_decision: "close-and-redesign"`) for blocking findings, `regression`, and `unexecuted` items and give `close-and-redesign` rows absolute precedence over `V_LAND` across `land-check`, `select`, `dispatch-check`, and `review-round` in both Python and TypeScript (Fixes #2969, Part of #2863).
- Retain intermediate `full_rebase: true` round authors and commits in `authors()` so intermediate conflict-resolution implementers and their families stay excluded under `High risk` after later rebases in both Python and TypeScript.
