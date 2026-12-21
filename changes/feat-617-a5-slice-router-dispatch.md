---
bump: patch
---

- Add the Slice A dispatcher under `engine/src/slice-router/` (part of `#617`): `dispatchSliceA` asks the slice router first and runs the TypeScript `classify`, `surface`, `policy`, `select`, `defer`, `escalate`, `dispatch-check` or `launch` only when the command routes to `native` or `node`, returning one `handled` or `defer` result shape. The eight commands join `PORTED_COMMANDS`, but the default `python` engine still routes every command to the Python bridge, and an unresolved assets path or git checkout root, an unknown command or a throwing handler defers to Python. Not wired into `cli.ts` yet; an end-to-end process test compares each command with `orch.py` byte for byte.
