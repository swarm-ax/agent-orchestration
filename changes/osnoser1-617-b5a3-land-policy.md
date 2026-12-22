---
bump: patch
---

- Port the `land-check` repository identity and landing policy to TypeScript under `engine/src/commands/landing/` (not yet wired into `cli.ts`; the Python command stays authoritative): the scoped legacy association hold, the `--repo-name` grammar, repository keys and aliases, the identity name by its source, the router admission, the checkout and ledger names, the owner association and its grant, the review options of an invalid target policy, the family-policy hold, and the risk and queue holds. The checkout, ledger, router and policy reads sit behind the new `PolicyFacts` and `IdentityRouter` ports. A differential process test compares about 3,060 operations with the Python oracle (part of `#617`).
