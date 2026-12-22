---
bump: patch
---

- Report a recorded review round in TypeScript under `engine/src/commands/review/` (not yet wired into `cli.ts`; the Python command stays authoritative). `reportReviewRound` follows `_report_review_round`: the round, family, evidence, resolved-findings and CI lines, the red-CI advisory, and the action for each outcome (candidate commit, cap, dirty range, nonblocking disposal, clean, classify, continue with the last-fix-round note, redesign), with the implementer escalation and the CI fixes in Python's order. The gate hold or pass, the identity router's observation, the projection advisories and the retry command keep Python's order through an injected port. A value Python would print in another form defers to Python. A seeded differential test compares the report with the real `_report_review_round` (part of `#617`).
