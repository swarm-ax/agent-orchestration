---
bump: patch
---

- Port the read-first refusal paths of `board`, `tick` and `snapshot` to TypeScript under `engine/src/commands/board/` (`#617` Slice C3). On a host with no assets, plans, ledger, worktree summary or repo policy, the module decides the argument refusals (invalid owner conversation ID, `board --all` without `--models`, `board --nudge --publish`, `tick --managed`/`--from`/`--snapshot` misuse, `snapshot` without listings or without `--from`), the fixed "no plans folder" board report, unreadable `tick` and `snapshot` inputs, and one empty T3 listing page. Everything else (JSON, publish, models, version acknowledgement, reconciliation, real plans or snapshots, `--out` writes, abbreviations, `--help`, non-ASCII input) returns `defer` so the Python oracle runs. No command routes to the module yet, so behavior does not change.
