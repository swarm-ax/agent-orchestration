---
bump: patch
---

- `land-check` and `review-round --land` with an idempotency key now read and change the forge without Python. The engine reserves the key first, so an interrupted call is never repeated (Part of `#3565`).
