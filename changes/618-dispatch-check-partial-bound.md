---
bump: patch
---

- Native `dispatch-check --selection --observed` replays a bound receipt with a partial observation, or with a worker that is not an ID, and refuses a worker that differs from the bound one as Python does (Part of #618).
