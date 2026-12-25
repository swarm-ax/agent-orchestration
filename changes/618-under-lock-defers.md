---
bump: patch
---
- The engine `status` and `probe` writers answer a rerun action when `assets.yaml` turns into a shape they defer on after they took its lock.
- The engine `failure` refusal writer makes every defer check before it creates the ledger folder or a lock.
