---
bump: minor
---

- Use a shared identity decision for review, dispatch, escalation and landing.
- Confirm a repository move in base `preferences.review.repo_transfers` and retry without repeating reviews.
- Resume the original cap for conflicting project names and plan references. Missing project retries use `"$CANONICAL_PROJECT"` and list verified names separately.
