---
bump: patch
---

- The engine answers explicit T3 snapshots on workspaces without assets even when plans, a ledger, worktree summaries or a repository policy are present. A policy that overrides Board options still defers.
- T3 snapshots can write UTF-8 JSON with printable Unicode IDs and a single Unicode separator in supported ISO timestamps. Python still handles uncertain Unicode IDs, encodings, paths and timestamp forms.
