---
bump: patch
---

- Under an explicit `ts` engine on Node, `select`, `dispatch-check`, `review-round` and `land-check` answer `--idempotency-key` calls without Python when they can check a stored success again before returning it; every other case still goes to Python with the same receipt.
