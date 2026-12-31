---
bump: patch
---

- Native `review-round` now answers when a local plan may own the requested range: it names the plan and the `review-round --cap` command as Python does, holds for the canonical project when several plans match, and records the round when the plan is not on that range (Part of #617, #618).
