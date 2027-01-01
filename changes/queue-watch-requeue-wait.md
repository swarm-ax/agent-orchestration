---
bump: patch
---

- Drop a pending dequeue notice when a fresh GitHub read confirms the same head is open with its queue label restored. Send the notice when requeueing cannot be confirmed.
- Let land-queue `wait` hand off to a healthy queue-watch service when it already watches the current heads for the calling thread. Use `wait --block` to keep polling for a terminal result. Manual polling can produce a second notice alongside the service.
