---
bump: patch
---

- Port the `land-check` live review signal and merge-queue choice to TypeScript under `engine/src/commands/landing/` (not yet wired into `cli.ts`; the Python command stays authoritative): the configured signal and the status template's PR number, the GitHub-adapter refusal, the status attestation and the trusted adapter's attested read, and `queue_enabled` with GitHub queue detection behind the new `LandingAdapter` port, its one-call recovery and its retry warning. A forge range or attestation that holds a number `JSON.parse` may round (past 2**53 - 1, or an infinity or NaN), or JSON nested more than 100 levels, hands the decision back to Python. Differential process tests compare about 4,600 operations, on namespaces parsed by the real CLI parser, with the Python oracle (part of `#617`).
