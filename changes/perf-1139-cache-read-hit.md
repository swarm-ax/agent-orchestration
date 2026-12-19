---
bump: patch
---
- Selection history: avoid rewriting `.selection-cache.json`, `.backlog-cache.json`, and `.compare-cache.json` on pure read hits (same file identity, offset, and no newly completed lines within `_VERIFY_MAX_AGE_NS`) by returning the cached active summary by identity instead of allocating a copy to bump `read_at_ns` or `reads_since_verification`.
