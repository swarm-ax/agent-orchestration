---
bump: patch
---

- Handle aliased probe targets sharing the same canonical account in order instead of deferring with `overlapping probe accounts`: reuse one live request when identity, credential fingerprint, request parameters, and cache rules match (keeping per-target policy, thresholds, `manual_reset`, and quota rows), run two ordered evaluations for injected doubles and `--fresh` (still honoring 429 cooldowns), and defer ambiguous overlaps pre-effect naming the conflicting provider IDs.
- Canonicalize Claude usage-cache keys on the resolved realpath so symlinked aliases share a single cache file and distinct real accounts sharing a lexical path stay isolated.
- Include normalized `group` in Antigravity probe target identity so distinct group filters on the same `home` run independently.
