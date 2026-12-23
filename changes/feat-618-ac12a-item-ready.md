---
bump: patch
---

- `item ready <plan> [--json]` and `item <plan> <id> --after IDs` run in TypeScript (`engine/src/commands/plans/`, part of `#618`, AC-12a). `ready` answers the queue of a plain plan under the default `board.state_prefixes` (ordered by longest downstream chain, with the schema-1 JSON page for `--json`); `--after` validates distinct, existing, acyclic prerequisites like the Python oracle. Titles the oracle would redact, `--full`, `--skip`, dispatch receipts, pause records and the other modes (`sync`, `handoff`, `lifecycle`), `--new` and `--json` on updates still defer to Python.
