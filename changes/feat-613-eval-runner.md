---
bump: patch
---

- Scenario evals gain a runner (`#613`): `engine/tooling/evals/cli.ts` runs each scenario `k` times through any adapter command in CLI and `orch mcp` modes, reports `pass^k` per mode with the CLI-vs-MCP difference and its binomial standard error, compares against a baseline report as advisory flips, and reserves trials from the monthly cap (`AO_EVALS_MONTHLY_TRIALS`) before starting.
