---
bump: patch
---

- Build `darwin-arm64` on Linux with `zig cc` in `native-release.yml` so a slow or missing macOS runner can no longer leave a GitHub Release with zero native assets (v0.138.0). `macos-15` now only smoke-tests the native-release-assets artifact (same bytes), is non-blocking, and reports failures in the job summary. Uploads put `SHA256SUMS` last and are serialized per tag in the `upload` job only. `npm-publish.yml` release mode retries until `SHA256SUMS` and every manifest target are uploaded and pass `sha256sum --strict -c`, then stages them with `tools/npm_stage.py` before `tools.npm_publish release`; `AO_NPM_PUBLISH` stays unset, and `docs/npm-bootstrap.md` requires build provenance attestations checked with `gh attestation verify` before enabling it. Part of #622.
