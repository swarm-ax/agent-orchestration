---
bump: patch
---

- Release obsolete land-queue batches as soon as their validation run can no longer publish, and replan surviving queued heads without retrying the old candidate.
- Optionally wake the land queue after a backoff using a GitHub environment timer. Configure `land-queue-backoff` for `main` with a five-minute wait timer and no secrets, then set `LAND_QUEUE_BACKOFF_WAKE=true`.
