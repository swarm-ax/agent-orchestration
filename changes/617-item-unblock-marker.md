---
bump: patch
---

- The engine now answers an `item` change, `plan close` or `decide` that unblocks a row when Current state already holds an `orch:unblocked` marker, or when the row's ID needs JSON escapes. It merges the ID into the first marker and writes it compact, as Python does. Before, these went to Python (`#617`).
