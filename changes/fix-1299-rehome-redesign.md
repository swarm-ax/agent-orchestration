---
bump: patch
---

- Allow `orch.py correct-identity` to re-home misattributed `external: "unverified"` bare `PR-N` rows to a different repository when run from the destination checkout with fetch-proven canonical target evidence, recording an append-only `identity-correction` event with `rehome_from` (#1299, #1314).
- Fail closed on re-homing already fetch-proven, adapter-proven, legacy, or `kind: "unverified"` rows, blank or padded `ref_identity.namespace`, padded `repo`, `rehome_from`, or source `row["repo"]` values, missing or adapter-only target proof, mismatched targets, and conflicting corrections across both `bindings()`/`load_bindings()` and `Scope` projections.
- Point users who supply an unproven cross-repository `--ref` on an `external: "unverified"` row to rerun with `--repo-dir <its checkout>`, and bump `_INDEX_FORMAT` to `4` so cached identity indexes rebuild with `rehome_from`.
