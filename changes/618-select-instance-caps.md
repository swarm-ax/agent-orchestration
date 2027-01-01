---
bump: patch
---

- Native `select` counts the occupied slots of a provider with `max_concurrent`: it picks an equivalent offer on a free provider or queues the step with the command that closes each stopped occupant (part of #618).
