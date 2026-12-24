---
bump: patch
---

- The TypeScript engine now answers `item` row writes on a host with an assets file, including `--thread`, and `item ready`/`item handoff` no longer defer on dispatch receipts whose state or target words are not ASCII (part of `#618`).
