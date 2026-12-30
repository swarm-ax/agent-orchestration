---
bump: patch
---

- Run `exhaust` natively for worker holds across multiple quota resets, model and group locks, and unknown reset times. Reuse the orchestrator ladder for cross-provider switches, and match Python's capability discovery and resume follow-up handling (#618).
