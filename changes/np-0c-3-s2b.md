---
bump: patch
---

- A JSON-RPC batch whose friction rows carry an idempotency key now runs without Python. Each receipt is checked before the first row is written, so a batch that needs Python is handed over whole (Part of `#3528`).
