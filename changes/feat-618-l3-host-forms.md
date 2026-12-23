---
bump: patch
---

- The TypeScript engine reads an assets file whose quoted strings start like YAML node syntax (`"!note"`), which made every `item ready` and `item handoff` of such a host run Python (`Part of #618`). Unquoted anchors, aliases, tags and block scalars still defer. `board` now answers its argument refusals, `--ack-version` included, on a host with an assets file; the report itself still runs Python there.
