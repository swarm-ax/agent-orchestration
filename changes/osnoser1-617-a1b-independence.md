---
bump: patch
---

- The engine gains the production independence reader for lineage certification, `independenceReader` (`engine/src/commands/review/independence.ts`, part of `#617`). The bridge for rounds Python records and the TypeScript round can pass it as `CertifyPorts.independence`; neither is wired to `cli.ts` yet.
- The reader fails closed, so it never certifies more than Python's land-check would count. Its runs that resolve nothing are a superset of land-check's: every author run in the ledger, the `disqualified_runs` of the ref's rounds under the catalog, and every review of another range than the recorded round's that lists `--resolves`. No review verifies an earlier round's unexecuted items. Such a run covers no range either, as land-check's `_implementer_run` marks it, so a delta that only a disqualified or author's review covers certifies nothing.
- When the catalog cannot be read, the reader keeps the ledger's authors and counts every round that names an identity as disqualified. When the ledger cannot be read, the round certifies nothing and `certifyRound` warns with its fixed cause.
- `resolve_review_model(accept_norm=True)` and `disqualified_runs` are ported.
- A round whose own run resolves nothing never certifies. A round that names its identity certifies through the bridge when the reader counts its reviewer. Without the reader it certifies nothing, and covers no range for a later round.
