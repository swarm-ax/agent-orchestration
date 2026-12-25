---
bump: patch
---

- Add K2b `assets.yaml` targeted line-editing primitives (`admitAssetsText`, `admitAssetsMapping`, `resolvePoolId`, `updateTopUpdated`, `providersSpan`, `topSectionSpan`, `yamlScalar`, `formatYamlField`, `prepareAssetsLines`, `finalizeAssetsText`, `editProviderLines`, `pyJsonDumps`, `writeApprovalLists`) under `engine/src/commands/assets/` with Suite 1 differential parity tests against Python; no CLI commands are wired yet (Part of `#618`).
