---
bump: patch
---

- `dispatch-check --selection` answers the receipt lookup refusals in the TypeScript engine (part of `#618`, AC-11a; not yet wired into `cli.ts`, and Python stays authoritative). Over a single-file ledger it refuses a blank or unprintable `--ref`, an unusable run ID, a missing or duplicate receipt, an invalid receipt and an expired or future-dated one, as `orch.py` does, without writing. A receipt Python would accept defers, so Python alone binds it and writes the ledger. So do a split or rotated ledger, a ledger over 1 MiB, harness overlays, a plans directory, a `Skill-version` or unreadable repository policy, `--repo-name` and `--final-review`.
