---
bump: patch
---

- Release verification compares recorded native answer counts per command across the two latest published versions. It warns for a drop greater than 20 percentage points and reports insufficient samples when either version has fewer than 20 calls. Set `AO_NATIVE_COVERAGE_DROP_PP` or `AO_NATIVE_COVERAGE_MIN_CALLS` to adjust those defaults.
