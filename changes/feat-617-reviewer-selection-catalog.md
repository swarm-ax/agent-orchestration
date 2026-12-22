---
bump: minor
---

- `engine/src/reviewer-selection/` ports the catalog and model-resolution helpers behind reviewer selection (#617): `loadCatalog`, `resolveModel`, `resolveImplementer`, `implementerSpellings`, `family`, `families` and `discovery`, differentially tested against the Python originals. Input whose result depends on Python's `casefold()`, `re.IGNORECASE` or `str()` raises `Defer`, so Python decides it. Nothing calls the module yet.
