---
bump: patch
---

- The host identity file is created without a lock: the creator writes a complete temporary file and links it into place without overwriting, then every creator reads the winner, so concurrent creators keep one identity and a partial `host-id` is never visible. An earlier release still creating it under `flock` and replacing the file can overwrite a winner only when both create it on the first run of a host.
