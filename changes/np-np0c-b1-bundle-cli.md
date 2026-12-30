---
bump: patch
---

- Build the signed Node bundle (`agent-orchestration-node.mjs`) from `engine/src/cli.ts` and include the `engine/src/cli.ts` closure (plus `engine/contracts/cli-v1.json`) in `SOURCE_HASH_INPUTS` and `.github/workflows/native-engine.yml`.
- Add bundle-safe entry/owner resolution (`self-entry.ts`), extract `buildStamp()` into `build-stamp.ts`, share bundled daemon identity via build stamp + `AO_SKILL_DIR`, resolve `references/` via `skillFile()` in `mcp/guides.ts` and `tools-cli.ts`, and emit `sh '<skill>/scripts/orch' mcp --token-helper <mode>` when installed without a checkout in `mcp/install.ts` / `mcp/install-config.ts`.
