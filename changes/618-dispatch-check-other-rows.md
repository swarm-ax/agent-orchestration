---
bump: patch
---

- The engine's `dispatch-check` verdict now classifies distinct local, unverified, legacy foreign, and same-item GitHub route/key-order ledger rows without deferring, while continuing to defer whenever foreign locality, plan transfer, or same-repository cap/advisory risk applies; `verdict-settings` now also accepts `none`, `max`, and `ultra` effort rungs with permanent `model@effort` and `provider:*` `approved_emergency` grants (Part of `#618`).
