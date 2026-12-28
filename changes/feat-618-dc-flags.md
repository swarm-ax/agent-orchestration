---
bump: patch
---
- The engine now answers `dispatch-check` calls that argparse refuses (a last flag without a value, the ambiguous `--repo`, unrecognized arguments) without handing them to Python.
