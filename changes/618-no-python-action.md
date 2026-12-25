---
bump: patch
---

- Print a no-Python `action:` line pointing at the installed skill's `references/no-python.md` via `skillFile()` (without naming `orch.py` or suggesting `install`) when `engine/src/dispatcher.ts` fails to spawn `python3` with `ENOENT` on non-`--rpc` calls, keeping exit `1`, the existing first error line, and the `--rpc` JSON error unchanged (Part of `#618`).
