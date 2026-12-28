---
bump: minor
---
- Set `AO_ENGINE=ts` to run eligible Node MCP calls (stdio and HTTP unkeyed fallback) without Python. Python remains the default. Set `AO_ENGINE=python` to roll back. Python pins in `preferences.runtime.engine` and `preferences.runtime.slice_overrides` take precedence. An enabled daemon keeps its existing dispatch policy. Native and bundled entry points are unchanged.
