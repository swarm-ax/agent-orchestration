---
bump: patch
---

- Keep the canonical forge URL in commands the TypeScript port suggests: `orchCommand` (`engine/src/commands/landing/command.ts`, shared by land-check and the review round) now prints the original `--ref` URL where an argument after `--ref` equals that URL's ledger key, as Python's `_orch_command` does since #1591. A differential process test compares it with the oracle (part of `#617`).
