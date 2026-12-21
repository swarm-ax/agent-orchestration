---
bump: patch
---

- Require contained fix reviews and intermediate reviews retiring pending findings to remain preserved across every merge on every ancestry path to the landing head, validating empty-interval SHAs and verifying non-automatic merge resolutions against fix paths and chained automatic-merge prefixes (#558, #1328).
- Fail closed on unreviewed or fix-touching non-automatic merges—including `-s ours`, `-X ours`, evil merges, renamed fix paths, octopus merges, and conflict merges that touch files modified by the fix—while keeping fast-forwards, automatic conflict-free two-parent merges, and reviewed conflict merges in unrelated files eligible (#558, #1328).
