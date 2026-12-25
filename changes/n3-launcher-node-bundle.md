---
bump: patch
---

- Add the launcher route to the skill's Node 26+ bundle (`scripts/engine.mjs`) in `orch-launcher.sh`, inert until a non-empty, readable bundle ships: `AO_NATIVE=0` with `AO_ENGINE=ts` runs `scripts/engine.mjs` on Node >= 26 (`_AO_NODE_REASON=disabled`) even when Python or a verified binary is present; otherwise, when no verified binary and no usable Python are available (and `assets.yaml` is absent or readable without an `engine: python` pin), the launcher runs `scripts/engine.mjs` on Node >= 26 (honoring an absolute executable `AO_NODE`, starting the detached background install when allowed without waiting, and passing `_AO_NODE_REASON` as `absent`, `offline`, `sandbox`, `blocked`, or `unsupported`). When Node is missing or below 26, the launcher skips the bundle and falls through to the bounded wait or an `action:` line naming Node 26+ (`#618`).
