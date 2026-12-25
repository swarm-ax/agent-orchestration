---
bump: patch
---

- Port stalled-claim quality-ledger rows (`_usage_item_label`, `_quality_claim_rows`, `_append_quality_claims`) into native `tick` so ticks with an unclaimed stalled alert and `ledger.usage_enabled` answer natively instead of deferring; keep `tick` out of `RELEASED`. Defer batched `tick --mine` before loading host assets, snapshot, or plans, and check conversation state and quality-claim preconditions before scanning ledger archives for tier actions (Part of #618).
