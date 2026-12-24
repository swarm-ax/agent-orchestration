---
bump: patch
---

- `hybrid` now answers in the engine only the forms of approved cutover stages (`#618`): `classify`, `policy` without `--check`, `plan-check` and `operator-turn status`. Every other command and form runs on Python, as under `python`. `ts` is unchanged.
