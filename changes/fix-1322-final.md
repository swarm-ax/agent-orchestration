---
bump: patch
---

- Reject unambiguous negation tokens (`no`, `not`, `none`, `never`, `neither`, `without`) before matching `known_pending` check names in `is_pending_checks_rejection` so literal check names like `"not"`, `"are not"`, `"No checks"`, or `"No CI"` cannot trigger a pending-checks retry, while preserving positive `not yet ...` templates and hyphenated check names (#1322).
- Accept strict single-line GitHub/GraphQL pending-check wrappers (`gh: Pull request Required status check "<name>" is expected.`, `gh: Required checks are pending (HTTP 422)`, and `GraphQL: Required checks are pending (enqueuePullRequest)`) when no non-422 HTTP code or partial GraphQL data is present (#1322).
- Reject duplicate JSON keys via `_no_dup_pairs` in `_gh` and `github_check_evidence` on `gh` exit code `0`, treating duplicate keys on `enqueuePullRequest` as `QueueOutcomeUnknown` with the `pending` attempt marker preserved (#1322, #1353).
- Validate raw GraphQL error messages with `_single_line` before `_forge_message` compaction in `_graphql`, fail closed whenever an `"errors"` key is present (including `[]`, `false`, or `null`), and reserve 400-char `_forge_message` truncation for display so multiple or long errors cannot hide a non-pending error and trigger a retry (#1322, #1353).
- Persist and reconcile the durable `pending` attempt marker across the `--receipt` GitHub queue path while preserving existing `admitted` markers across alternating single-call and `--receipt` flows without mutating or deleting them (#1322, #1353, #1359).
- Classify incomplete `enqueuePullRequest` acknowledgments (`mergeQueueEntry: null`, `{}`, or blank `id`) as `QueueOutcomeUnknown` unconditionally in both single-call and `--receipt` flows, reconcile already-merged PRs before preflight rejects `PR is closed` (preserving missing-`--target` validation and matching receipt `ref`), and omit invalid `--queue-confirmation` instructions when `--adapter github` is used (#1322, #1359, #1365).
