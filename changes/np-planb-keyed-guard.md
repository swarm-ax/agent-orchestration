---
bump: patch
---

- Hand keyed RPC, daemon, MCP and pipe mutations to Python before the native worker can change state. Refuse when Python is unavailable or disabled. Check the step's history before acting manually, since pipe derives a separate key for each step (#3565).
