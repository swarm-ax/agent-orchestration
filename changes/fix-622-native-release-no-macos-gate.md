---
bump: patch
---

- Build `darwin-arm64` on Linux with `zig cc` in `native-release.yml` so a slow or missing macOS runner can no longer leave a GitHub Release with zero native assets (v0.138.0). `macos-15` now only smoke-tests the uploaded binary, is non-blocking, and reports failures in the job summary. `npm-publish.yml` release mode waits for the release's `SHA256SUMS`, verifies every asset with `sha256sum -c`, and stages them with `tools/npm_stage.py` before `tools.npm_publish release`; `AO_NPM_PUBLISH` stays unset. Part of #622.
