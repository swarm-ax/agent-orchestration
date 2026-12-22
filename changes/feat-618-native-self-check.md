---
bump: patch
---

- Add `--self-check` to `engine/src/main.ts` (`Part of #618`): exits `0` and prints single-line JSON `{ schema: 1, engine_version, source_tree, platform, arch }` when `AO_BUILD_ENGINE_VERSION` and `AO_BUILD_SOURCE_TREE` are present, and fails closed with exit `1` and an error on stderr when either is missing or empty. Keeps the `win32` check ahead of `--self-check`.
- Stamp `AO_BUILD_ENGINE_VERSION` and `AO_BUILD_SOURCE_TREE` at compile time via `scriptc build --define` in `engine/tooling/native-build.ts`: defaults to `skills/agent-orchestration/SKILL.md` front matter `version` and `git rev-parse HEAD^{tree}` (falling back to the SHA-256 input digest outside a git checkout), validates both against the `#1582` manifest regexes, and bakes them into the native binary so caller environment variables cannot spoof them.
