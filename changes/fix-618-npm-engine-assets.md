---
bump: patch
---

- The npm publish job now takes its binaries from the attested `engine-v<version>` release instead of assets uploaded to the `v*` release, checking each file's attestation against `engine-release.yml`, the engine tag and its commit. The `native-release.yml` workflow that uploaded and replaced assets on a published release is removed, so the `v*` release carries no uploaded assets and immutable releases fit it. A release whose `engine/` has no matching `engine-v*` tag cannot be published to npm until that tag is built; `AO_NPM_PUBLISH` stays off until then.
