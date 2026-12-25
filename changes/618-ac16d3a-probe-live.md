---
bump: patch
---

- Add AC-16d3a live `probe` runner and `probe --init` under `engine/src/commands/assets/` (`probe-live-args.ts`, `probe-live.ts`, and barrel `entry-probe-live.ts`) with pluggable sampler and quota-ledger ports, missing-assets unsaved mode, default provider seeding, Check #62 defer-before-lock/mkdir/write guards, Check #65 under-lock fail-closed handling, and `preferences.daemon.durability` over the single assets lock (`#618`).
