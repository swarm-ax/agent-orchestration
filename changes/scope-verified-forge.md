---
bump: patch
---

- Handle alternate verified-forge `implementation` rows (URL, `proof.route`, `proof.adapter`, flattened URL, `ref_shadow`, aliased repo, and `github.com` `issue`), own-verified `review-cap`, and `path#N`, uppercase, aliased-repo, and legacy qualified forge history rows natively in `scope` while preserving `identity-correction`, control/blocking, non-GitHub `pull`-vs-`issue`, malformed `proof.fetch`, and `ctx.locked` safety boundaries (Refs `#618`).
