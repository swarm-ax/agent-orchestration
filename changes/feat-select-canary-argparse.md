---
bump: patch
---
- Extend native `select` to handle ordinary `--fallback` and `--below-tier` requests when the chosen route does not use those policies, `--fail-on-low` when all pools are healthy and there is no ranking history, and `--full` on argument refusals with plain assets. Handle early `--override` and `--reason` refusals for inline discovery. Python still owns override receipts, detailed rankings, and unsupported argument forms (Part of #618).
