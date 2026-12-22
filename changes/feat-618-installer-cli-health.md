---
bump: patch
---

- Add `orch install --manifest <file> [--cache-dir <dir>] [--offline] [--require-native]` and `orch gc [--cache-dir <dir>] [--dry-run]` to the Node CLI (`Part of #618`). `install` downloads, verifies and activates a pinned engine release, checks it against the `engine.txt` beside the manifest, and records the outcome in `<cache>/native.health.json` (mode `0600`, no error text). `gc` removes old releases under the install lock. `AO_RELEASE_BASE_URL` downloads from a mirror; the pinned SHA-256 still decides. No engine release is published yet.
- `bin/orch` runs the cached binary only if an `engine.txt` beside the launcher, when present, pins its digest. `AO_NATIVE=require` makes it fail instead of running on Node, `install` and `gc` always run on Node, and it stops after 40 links.
- The installer checks each redirect target before it sends a request, stops a download at its pinned size, removes the empty directories that a failed install created, and replaces a directory found at `current.blocked`.
- `native-build.ts` stamps the input digest only outside a git checkout: a git failure inside one now stops the build. It reads the `version` of `SKILL.md` with the same strict pattern as the engine.
