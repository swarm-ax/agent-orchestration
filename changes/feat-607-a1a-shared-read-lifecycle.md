---
bump: patch
---

- The daemon's shared forge reads can now be cancelled per caller (part of `#607`). `BatchObserver.observe` and `ForgeClient.graphql` take an optional `signal`. A caller that cancels rejects at once with its own reason, in every phase (queued behind a forge backoff, waiting for an observer slot, before headers, while the body is read). A read that other callers still wait for keeps running. When the last caller leaves, the read is aborted or dropped from the queue (nothing is sent later), its keys are freed in that same tick so a retry starts a fresh read, and no abort listener stays behind. A read that was abandoned never fills the cache when it settles late. A stale-while-revalidate refresh is no longer ended by the caller the cache answered. Board and land-check results are unchanged.
