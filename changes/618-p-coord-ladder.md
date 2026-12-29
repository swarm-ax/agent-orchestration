---
bump: patch
---

- Port coordinator routing (`orch_coordinator_routing.py`) into the native TypeScript orchestrator ladder (`ladder-coordinator.ts` and `ladder.ts`), so single open owned plans route provider-switch prompts to `ask coordinator <id>` without deferring to Python (Part of #618).
