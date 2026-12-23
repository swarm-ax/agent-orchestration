---
bump: patch
---

- `review-round --from-report` can run in the TypeScript round where the evidence store cannot act (part of `#617`, CRA `#1329` P2-1). The router does not use the port yet. The new `engine/src/commands/review/evidence-store.ts` decides this before the round writes its row: `preferences.evidence_store` is absent or null and `swarmready` is not on `PATH`, or it sets `enabled: false`. There Python's store prints, creates and runs nothing, so the round's output is Python's. Any other setting defers the round to Python before any effect.
