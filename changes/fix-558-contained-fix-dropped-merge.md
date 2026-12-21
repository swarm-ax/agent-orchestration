---
bump: patch
---

- Require contained fix reviews (and intermediate full/fix reviews retiring pending findings) to remain preserved on every ancestry path to the landing head before counting as resolved (#558).
- Fail closed on non-automatic merges after a contained fix or intermediate review—including `-s ours`, `-X ours` conflicts, evil merges dropping changes, and octopus merges—while keeping fast-forwards and clean automatic two-parent merges eligible, printing the existing `--resolves` recovery command when unpreserved.
