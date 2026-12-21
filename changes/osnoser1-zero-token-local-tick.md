---
bump: minor
---

- Zero-token supervision, slice 2b (`#612`, `#498`): `node engine/src/supervision/entry.ts tick [--plans-dir DIR] [--snapshot FILE] [--assets FILE] [--now ISO]` runs the deterministic all-plans tick without an LLM when `preferences.tick.sources` includes `local`. It reads `<plans-dir>/.conversations.snapshot.json` by default, keeps its claims in `.conversations.local.json` (honouring the days Python's tick already claimed) and, for new crossings only, prints and appends to `.supervision.envelopes.jsonl` one informational envelope per owning coordinator (`requiresResponse: false`, `requestsWork: false`); quiet ticks print nothing. It never acts on a worker or a PR. `AO_SUPERVISION=0` turns it into a no-op. When an item's worker thread is the plan's own `Owner thread`, the envelope asks to `reconcile <plan>/<item> with its next milestone; no child result to collect` (#498); other abandoned-child warnings are unchanged.
