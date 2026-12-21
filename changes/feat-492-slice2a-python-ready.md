---
bump: minor
---

- Order `item ready` by critical path (longest downstream dependency chain first, plan order breaks ties; iterative, cycle-safe) and add `item ready <plan> --json`, which also prints the pending dispatch requests and the normalized `board.state_prefixes` (configured and casefolded) for other runtimes (part of `#492`, `#1334`).
