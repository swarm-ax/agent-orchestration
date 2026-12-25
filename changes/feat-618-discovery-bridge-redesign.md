---
bump: minor
---

- `engine`: wire TS-to-Python `--available @<cache>` discovery bridge injection into `main.ts`, `wire.ts`, `wire-node.ts`, and `wire-native.ts` with per-command `--assets` guard resolution (before `--`), default-assets engine/pin gating, pass-through to Python when assets fail to load, design §5.4 cross-harness `launch` rules, non-T3 `--harness` prefixing for Python calls, and `RELEASED` isolation (Part of #618, #1993).
