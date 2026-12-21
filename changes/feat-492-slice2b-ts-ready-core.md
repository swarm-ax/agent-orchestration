---
bump: minor
---

- Add `plan ready --file <plan.md> [--state-prefixes-json <json>] [--json]` to the TypeScript CLI: pending items whose prerequisites are finished, longest downstream chain first, with Python's `item ready` rules for states, owner decisions and dependency problems (pause scopes and dispatch receipts follow in the next slice). Pass the output of `orch.py item <plan> ready --json` as `--state-prefixes-json` to use configured `board.state_prefixes`; the defaults are Python's, and `plan lookup` and `plan ready` now treat only column-0 headings as section bounds, so an indented heading no longer hides the Items table or adds a second Current state (part of `#492`, `#1334`).
