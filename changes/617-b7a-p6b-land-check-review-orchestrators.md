---
bump: patch
---

- Port B7a P6b of the `land-check` review gate I orchestrators to the TypeScript engine (`#617`): `_landing_review_evidence` (two-pass trusted/all rows, `reviewDecisions`, `budgetReady`, verification hold/waiver/missing-scope via `checkLandingVerification`, `holdReviewFindings` with `CAP = 10`, `#1716 v2` `collectLinkedRounds`/`evaluateLinkedFindings`, `missing-range`, `review-ledger`, `review-evidence` + `LandingAdviceError` advisory/projection recovery, and `review-identity`), plus helpers (`reviewDiscovery`, `suspiciousRepo`, `reviewExceptionMatches`, `landingFixCommand`), exposed via `engine/src/commands/landing/entry-p6b.ts` with silent `Defer` on unsupported/malformed shapes (including `__proto__` keys).
