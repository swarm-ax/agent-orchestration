---
bump: patch
---

- Continue the TypeScript port of `land-check` under `engine/src/commands/landing/forge/` (not yet wired into `cli.ts`; the Python command stays authoritative). It adds the landing ref key (`landing_ref_key`, `github_receipt_key`, `_legacy_pr_url_key`): the labels that name a landing's pull request or its linked issues, in their canonical, URL, short, historic GitHub slug, ledger and numbered forms, each keyed to the pull request's ref. `ForgeItem.policy_key`'s repository fold now takes the default port, as `_policy_forge_repo` does, so pull request URLs over HTTP drop port 80. A label with non-ASCII text defers, since Python's Unicode case folding decides it. A differential process test compares 3,000 seeded labels for 300 seeded pull requests and their issues with Python's functions (part of `#617`).
