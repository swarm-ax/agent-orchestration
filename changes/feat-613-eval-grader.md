---
bump: patch
---

- Scenario evals gain a deterministic grader (`#613`): `engine/tooling/evals/grade.ts` checks ordered commands, forbidden commands, final files and the call budget of CLI and `orch mcp` trials, normalizing MCP calls back to CLI commands through the same op table the server uses. The grader is shape-only by design (values checked for presence, positionals before the first flag, requests not results); the limits are listed in `evals/README.md`.
