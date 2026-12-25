---
bump: patch
---

- Ship the verified `engine-v0.144.7` Node 26 fallback bundle as `skills/agent-orchestration/scripts/engine.mjs` alongside its pin file `skills/agent-orchestration/scripts/engine-node.txt` (`#618`).
- Verify `scripts/engine-node.txt` format, `scripts/engine.mjs` SHA-256, and version membership offline via `engine/tooling/parity/node-pin-check.ts` in fast-gates and repository rules checks, and in repository rules checks also download the `engine-v<version>` release asset and verify its SLSA attestation when the pin files change (`#618`).
