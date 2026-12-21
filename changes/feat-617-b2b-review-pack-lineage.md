---
bump: patch
---

- The engine `review-pack` command (`node engine/src/cli.ts review-pack`) adds a read-only `lineage` section when given `--repo R --pr REF [--linked-issue ID]... [--state-db PATH]` (`#617` Slice B2b); these flags no longer exit 2. It reads the state store without writing to it. The section holds the production metrics of `base...head` (classified like `collect_lineage_metrics`, and counted the same way whatever the local Git diff, submodule or big-file settings), the inferred lineage, the v3+ monolith guard and, when the guard blocks, the CARB `lineage_v3_monolith` budget decision.
- The lineage section reports `unavailable` with a reason and an action under `AO_NO_DAEMON=1` or `AO_ENGINE=python`, for a `--diff` file, for a path that is not valid UTF-8, when `--state-db` is not a regular file (a FIFO is never opened, and the path is resolved by the operating system's `realpath`, which follows symlinks before `..` and rejects a file used as a directory, never as an SQLite `file:` URI or `:memory:`), when the state store is missing or unreadable, and when Git fails. The exit code still depends only on sieve blockers.
