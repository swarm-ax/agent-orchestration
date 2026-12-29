---
bump: patch
---

- Native `orch launch` dispatch now handles non-compiled reviewer launches (stages 1–3, including same-family headers/notes and `previous implementation` labeling) and orchestrator launches with or without single-item and multi-item plans (`plan-check` gating, handoff/ready/close headers, and compiled orchestrator receipts). Compiled reviewer launches stay deferred for a follow-on slice.
