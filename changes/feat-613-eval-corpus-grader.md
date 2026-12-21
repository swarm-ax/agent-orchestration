---
bump: patch
---

- Scenario evals start (`#613`): `evals/scenarios.json` holds 20 held-out and 6 development scenarios that check whether an agent follows the skill's action lines, and `engine/tooling/evals/` grades CLI and `orch mcp` trials deterministically (ordered commands, forbidden commands, final files, call budget). `AO_EVALS_MONTHLY_TRIALS` (default `600`, `0` disables) caps agent trials per UTC month.
