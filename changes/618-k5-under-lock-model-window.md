---
bump: patch
---
- Native `exhaust` returns `handled` with exit code 1 and `action: assets changed during write; rerun ...` when `assets.yaml` changes to an unsupported shape while waiting on or inside lock K (Check #65).
- Native `exhaust` handles `--model` (group lookup, alias/prefix resolution, `exhausted_models` individual locks, carrier creation, and ungrouped seeding) and `window:`/`windows:` reset snapping natively with Python parity.
