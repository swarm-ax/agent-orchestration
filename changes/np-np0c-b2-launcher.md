---
bump: patch
---

- Route `NODE_ONLY` transports (`daemon`, `mcp`, `pipe`, `--rpc`, `--rpc-worker`) through the Node 26+ bundle (or checkout `engine/src/cli.ts`) in `orch-launcher.sh`, keeping `AO_ENGINE=python` rollback and no-Node-26 Python hosts working while `orch.py` exists and `AO_ALLOW_PYTHON!=0`, never refusing `hybrid`, and failing closed with an actionable Node 26+ / `AO_NODE` message when `AO_ALLOW_PYTHON=0` or Python is unavailable.
- Fail closed before `main()` in `engine/src/native.ts` for `daemon`, `mcp`, `pipe`, and `--rpc-worker` with exit 1, zero writes, no Python, and `error:` / `action:` pointing to `scripts/orch <cmd>` on Node 26+.
