---
bump: patch
---

- Report `board` over a plans folder with plans in TypeScript (`Part of #618`), on a host with no assets, ledger or repo policy: the default and `--full` text report, with `--plans-dir`, `--now`, `--nudge` when nothing is stale, and `--all`'s refusal, as `orch.py board` prints them. Anything else still runs in Python: `--json`, `--mine`, nudge offers for stale owned plans, plans that name a repository, legacy tables and thread snapshots, pause records, recorded or related decisions, conversation alerts and the forge cache.
