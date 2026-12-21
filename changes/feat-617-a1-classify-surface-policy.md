---
bump: patch
---

- Port `classify`, `surface` and the plain-field `policy` renderer to TypeScript under `engine/src/commands/selection/` (not yet wired into `cli.ts`; the Python commands stay authoritative). Every ported case matches `orch.py` byte for byte in a differential process test, and anything the port cannot reproduce exactly (typed policy fields, policy diagnostics, `--check`, `surface --repo`, recorded holds) defers to Python (part of `#617`).
