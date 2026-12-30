---
bump: patch
---
- Allow `harnesses:` overlays in native `exhaust` via `admitAssetsMapping(..., { allowHarnesses: true })` and guard under-lock `preferences.ledger` mutations with a type-tagged key treating absent `assets.yaml` as an empty mapping (PR 3/3 of #3235, fixing R2b and R5).
