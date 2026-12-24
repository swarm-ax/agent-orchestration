---
bump: patch
---

- The test entry points clear an exported `AO_ENGINE` or `AO_NATIVE`, so a harness that runs the shadow does not change what the tests exercise (part of `#618`).
