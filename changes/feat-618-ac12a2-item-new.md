---
bump: patch
---

- `item <plan> <title> --new` runs in TypeScript (`engine/src/commands/plans/`, part of `#618`, AC-12a2): it appends a row with the oracle's generated `i-<8 hex of the title's SHA-256>` ID (`-2`, `-3` ... when taken), state `pending` and owner `no`, then applies the other item flags; an existing ID or title is only updated. A title shaped like a generated ID, a missing `--new`, a missing item and the blocked/needs-owner advisories still defer to Python.
