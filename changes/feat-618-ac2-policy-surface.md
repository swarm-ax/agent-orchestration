---
bump: patch
---

- Handle more of `policy` and `surface` on real hosts in the TypeScript engine (part of `#618`, not yet wired into `cli.ts`; Python stays authoritative). `policy` now answers typed `High risk`, `Known failures`, `Retro lanes`, choice and option-map fields, repository policy diagnostics, `--review-required` and `--check` for a policy without links or `retro` preferences. `surface` now answers decimal, exponent and non-finite `--expected-hours`, invalid or unreadable `Surface` policies and float thresholds in `assets.yaml`. What only Python can word or resolve still defers.
