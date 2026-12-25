---
bump: patch
---

- Print the launcher's no-Python `action:` line (without naming `orch.py`) when `engine/src/dispatcher.ts` fails to spawn `python3` with `ENOENT` on non-`--rpc` calls, keeping exit `1`, the existing first error line, and the `--rpc` JSON error unchanged (Part of `#618`).
