---
bump: patch
---

- Add recoverable migration and old-writer exclusion to the common SQLite keyed receipt store (`AO_IDEMPOTENCY_BACKEND=sqlite`), with an exhaustive store lifecycle state machine and production backend wiring without test hooks (Part of #618).
