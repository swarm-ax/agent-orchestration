---
bump: patch
---

- Fix the installed Node bundle (#3379): `mcp` reads `SKILL.md` from the installed skill, `mcp` and `pipe` start their TypeScript workers from the bundle, the daemon no longer stops itself or fails to watch engine sources, and the bundle carries `bridge.py`, so calls that defer to Python work again.
- Without Node 26+ or the bundle, `daemon`, `mcp` and `pipe` name what is missing instead of `orch.py`'s `invalid choice`.
