---
bump: patch
---

- The engine now answers `dispatch-check --selection` with its `ok` verdict for the first review round of a pull request: it binds the receipt and records the `dispatch-check` row as Python does. Later rounds, implementers, mismatches and paused plans still leave the call to Python (#618).
