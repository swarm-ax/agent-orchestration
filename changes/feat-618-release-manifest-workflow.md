---
bump: patch
---

- Add the `Engine release` workflow (`Part of #618`). An `engine-v<version>` tag on a commit of `main` builds the five POSIX binaries, installs the result from a local mirror, attests its provenance and publishes the binaries with `manifest.json` and `engine.txt` in a GitHub Release. A manual run is a dry run that publishes nothing. No run uploads Actions artifacts.
- Add `engine/tooling/release-manifest.ts`, which writes `manifest.json` and `engine.txt` for a complete set of binaries and checks both with the parsers of `orch install`.
- `Native engine` CI checks that `orch --self-check` reports the built version and source tree, with an empty environment and with spoofed build variables.
- The installer never follows a redirect to a URL with credentials. An empty `HOME` without `XDG_CACHE_HOME` or `AO_BIN_CACHE_DIR` is now an error instead of a cache relative to the working directory.
