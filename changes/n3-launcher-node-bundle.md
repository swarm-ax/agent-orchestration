---
bump: patch
---

- Add the launcher route to the skill's Node 26+ bundle (`scripts/engine.mjs`) in `orch-launcher.sh`, inert until the bundle ships: when no verified binary is available, either `AO_NATIVE=0` with `AO_ENGINE=ts` (`_AO_NODE_REASON=disabled`) or a missing Python fallback without an `engine: python` pin runs `scripts/engine.mjs` on Node >= 26 (honoring an absolute executable `AO_NODE`, starting the detached background install when allowed without waiting, and passing `_AO_NODE_REASON` as `absent`, `offline`, `sandbox`, `blocked`, or `unsupported`). When Node is missing or below 26, the launcher skips the bundle and falls through to the bounded wait or an `action:` line naming Node 26+ (`#618`).
