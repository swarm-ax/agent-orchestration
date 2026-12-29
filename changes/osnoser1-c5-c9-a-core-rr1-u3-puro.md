---
bump: patch
---

- Answer `review-round` candidate tree SHAs natively in `reviewedRange`, matching Python's eligibility validation, evidence checks, and pre-lock deferral for `--from-report` candidates.
- Resolve unique fetched remote default tips and format unverified-base refusals natively in `reviewedRange` while preserving promisor deferrals.
