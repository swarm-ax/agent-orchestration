---
bump: patch
---

- Hand keyed RPC, daemon, MCP and pipe mutations to Python before the native worker can change state. Refuse when Python is unavailable or disabled. Check the step's history before acting manually, since pipe derives a separate key for each step (#3565). The forced Node CLI (`cli-node`) can still write a row and report success when receipt cleanup fails. For keyed calls, do not set `AO_ENGINE=ts` and `AO_NATIVE=0` together. Use the default hybrid CLI with Python available. PR-1 and PR-2 will cover this path together. The next release requires verified coverage of this case.
