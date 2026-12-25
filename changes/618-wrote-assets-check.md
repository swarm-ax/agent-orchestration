---
bump: patch
---

- When the engine fails after writing the assets file, its `action:` line now says to run `scripts/orch check --assets <file>`, which validates the file, instead of `cat <file>`. The file counts as the assets file when it is named `assets.yaml`, or when `--assets` or the assets path names it (`#618`).
