---
bump: patch
---

- Opt-in automatic context refresh is requested only for a settled T3 thread with a complete, verified and answered owner stream (`AO_CONTEXT_OWNER_STREAM`), which the capsule now carries.
- `context.refresh_percent` no longer raises the refresh threshold above the 150,000-token default cap.
