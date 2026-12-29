---
bump: patch
---

- Optionally wake the land queue after a backoff without holding a runner during the wait. Configure `land-queue-backoff` for `main` with a five-minute wait timer and no secrets, then set `LAND_QUEUE_BACKOFF_WAKE=true`.
