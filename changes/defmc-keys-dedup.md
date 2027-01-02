---
bump: patch
---

- Deduplicate `reviewWriter` writes by optional `dedupKeys` under the writers' lock on the canonical ledger path (matching Python `core._append_ledger` equality, missing-key, and corrupt-line semantics) and forward `keys` from `defMC` in `engine/src/commands/landing/node-compositor.ts` so retried `land-check` calls do not append duplicate `merge-review-chain` rows.
