---
bump: minor
---

- `plan ready` in the TypeScript CLI now reads the plan's `orch:paused` record (fences ignored, column-0 marker inside Current state, same item and ref scopes and repository inference as `orch_pause.py`) and `<plan>.dispatch.json` (strict schema, fails closed on malformed receipts), so held and reserved items are not listed as ready. `--json` adds `pending` (`request`, `item`, `step`), like `orch.py item <plan> ready --json` (part of `#492`, `#1334`).
