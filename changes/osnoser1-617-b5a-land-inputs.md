---
bump: patch
---

- Port the first `land-check` decisions to TypeScript under `engine/src/commands/landing/` (not yet wired into `cli.ts`; the Python command stays authoritative): the invocation flags with Python's truthiness, the `_land_check_command` and `_orch_command` retry commands, the landing fingerprint and one-call admission path, the `--queue-confirmation` hold, and the follow-up and checkout holds `_landing_inputs` applies before it reads the checkout, with the separate-preflight recovery command. Differential process tests check about 1,000 namespaces, parsed by the real CLI parser, and 300 fingerprint values against the Python oracle (part of `#617`).
