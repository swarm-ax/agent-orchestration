---
bump: patch
---

- Route hybrid engine selections through TypeScript in the daemon and MCP, with Python fallback for deferred calls. Reject invalid engine selections in MCP and honor AO_ALLOW_PYTHON=0 before forwarding or invoking Python.
