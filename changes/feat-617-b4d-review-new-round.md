---
bump: patch
---

- Port the pure rules that annotate and judge a new `review-round` round to TypeScript under `engine/src/commands/review/` (not yet wired into `cli.ts`; the Python command stays authoritative): the lineage depth and hygiene-delta annotations, the CARB divergence breaker (reusing the ported convergence rule), full delta coverage, the patch id and round charge of a clean-tree range (git and version reads injected), and the final review after the cap, with Python's exact messages. Differential process tests compare more than 13,000 operations with the Python oracle (part of `#617`).
