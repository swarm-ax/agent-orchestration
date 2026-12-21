---
bump: patch
---

- Reject unambiguous negation tokens (`no`, `not`, `none`, `never`, `neither`, `without`) before matching `known_pending` check names in `is_pending_checks_rejection` so literal check names like `"not"`, `"are not"`, `"No checks"`, or `"No CI"` cannot trigger a pending-checks retry, while preserving positive `not yet ...` templates and hyphenated check names (#1322).
- Accept strict single-line GitHub/GraphQL pending-check wrappers (`gh: Pull request Required status check "<name>" is expected.`, `gh: Required checks are pending (HTTP 422)`, and `GraphQL: Required checks are pending (enqueuePullRequest)`) when no non-422 HTTP code or partial GraphQL data is present (#1322).
- Reject duplicate JSON keys via `_no_dup_pairs` in `_gh` and `github_check_evidence` on `gh` exit code `0`, treating duplicate keys on `enqueuePullRequest` as `QueueOutcomeUnknown` with the `pending` attempt marker preserved (#1322, #1353).
- Validate raw GraphQL error messages with `_single_line` before `_forge_message` compaction in `_graphql`, treating partial data, non-dict or non-string error entries, empty messages, and any embedded line separator (`\x1c`, `\x1d`, `\x1e`, `\x0b`, `\x0c`, `\x85`, `\u2028`, `\u2029`, `\r`, `\n`) as `QueueOutcomeUnknown` (#1322, #1353).
