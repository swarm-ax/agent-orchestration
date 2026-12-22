---
bump: patch
---

- The `review-pack` lineage section (`node engine/src/cli.ts review-pack --repo R --pr REF --state-db PATH`) now starts where `review-round` starts a PR's first round (`#617` Slice B3c-1). A PR that already has a lineage row, for example one that closed and was reopened, builds only on PRs recorded before it, so it never takes a later follow-up as its parent.
- The section reports `version`, `round` and `scopeRatchet`, and its text line ends with `first round vN r1` (with `with the Scope Ratchet` from v2 on). It no longer reports `similarity`, `sharedIssues` or `resetBySimplification`. A failed lineage read from the state store is reported as `unavailable` with the store's reason, never as a root PR.
- When the v3+ monolith guard blocks, the section suggests how to split the change: `splitGroups` in JSON and one `Split group PREFIX: N files (...)` line per group in text. The files are grouped by top-level directory, or by `packages/NAME` and `apps/NAME`, over the same files whose lines the guard counted: the production files, or every non-generated file when no production file changed.
- The in-memory snapshot of the state store is now read-only as well. An SQLite authorizer refuses every statement that would change it, attach a file or run a pragma, including `VACUUM` and `VACUUM INTO`. The only exception is the TEMP table the lineage start needs, and it stays in memory.
