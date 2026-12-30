---
bump: patch
---

- engine (`item lifecycle`): validate Codex session UUIDs natively, accept `milestone-<32hex>` dispatch receipts with canonical `Receipt` key ordering (`SC6014`), and apply verified terminal lifecycle events (pre-write receipt durability, pending launch retirement, successor `reserve:` advance, retro advisory, and harness-aware `Owner thread:` action) without deferring to Python (Part of #618; milestone apply follows in PR A2).
