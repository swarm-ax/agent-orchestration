---
bump: patch
---

- Scenario evals start (`#613`): `evals/scenarios.json` holds 19 held-out and 6 development scenarios that check whether an agent follows the skill's action lines, loaded and validated by `engine/tooling/evals/scenarios.ts`; a process test fails when a scenario names a command or flag the real CLI help does not list. The runner that follows will read `AO_EVALS_MONTHLY_TRIALS` (default `600`, `0` disables) as the per-UTC-month cap on agent trials.
