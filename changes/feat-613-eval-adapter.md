---
bump: minor
---

- Scenario evals gain a ready adapter (`#613`): `engine/tooling/evals/adapter.ts` runs one headless agent per trial through the `AO_EVALS_HARNESS` command template in a fresh sandbox, records CLI calls through `orch`/`orch.py`/`gh` shims (gh never reaches the network) and MCP calls through a recording stdio proxy in front of a real `orch mcp`, and prints the trial record the runner grades. `evals/README.md` documents the settings, the weekly-run recipe and the rule that mcp trials run without shell tools.
