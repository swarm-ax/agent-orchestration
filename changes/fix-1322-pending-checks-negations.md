---
bump: patch
---

- Reject unambiguous negation tokens (`no`, `not`, `none`, `never`, `neither`, `without`) before matching `known_pending` check names in `is_pending_checks_rejection` so literal check names like `"not"`, `"are not"`, `"No checks"`, or `"No CI"` cannot trigger a pending-checks retry, while preserving positive `not yet ...` templates and hyphenated check names (#1322).
- Accept strict single-line GitHub/GraphQL pending-check wrappers (`gh: Pull request Required status check "<name>" is expected.`, `gh: Required checks are pending (HTTP 422)`, and `GraphQL: Required checks are pending (enqueuePullRequest)`) when no non-422 HTTP code or partial GraphQL data is present (#1322).
