---
bump: minor
---
- Anchor Merge Queue landing receipts and in-flight admission to `Policy-Blob-Hash` (`sha256` of committed `.agents/orchestration.md` and `AGENTS.md` blob OIDs, fetched in the same GraphQL preflight query) plus `merge-base` and ancestor checks, with safe read-only `--refmap=` auto-fetch for missing commits; fail closed on policy edits, force-pushes, merge-base shifts, or linked-issue drift.
- Release `ledger.jsonl.reviews.lock` before gate evaluation and forge network calls, acquiring `.reviews.lock` only for atomic ledger snapshot/append and isolating concurrent PRs on per-target `land.<sha256(target)>.lock` locks.
- Add optional `Merge-queue-checks: auto | before-enqueue | in-queue` repository policy key (default `auto`) with 4xx pending-check degradation in `in-queue` and bounded `--wait-checks` polling on `land-check --operation merge`.
- Add single-pass in-memory ledger snapshots in `review-round` and `land-check`, and composable `review-round --land` (compatible with `--adapter`, `--target`, `--risk`, `--wait-checks`) returning `queued`/`merged`, `waiting_checks`, or `held:<reason>` with the exact next `action:` command.
