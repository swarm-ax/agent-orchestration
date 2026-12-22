# reviewer-selection

TypeScript port of the catalog and model-resolution helpers that reviewer selection uses in Python
(`orch_assets.py`, `orch_assets_models.py`, `orch_dispatch_reviewer.py`). Part of the `ReviewerSelection`
port that the review rounds call (#617, B4).

| Function                                   | Python                                                                                      |
| ------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `loadCatalog(catalogPath, assetsPath)`     | `load_catalog_with_local` (bundled catalog plus `catalog.local.yaml`)                       |
| `resolveModel(catalog, spelling)`          | `_catalog_model_resolver(catalog)(spelling)`: the model and whether the match was ambiguous |
| `resolveImplementer(catalog, implementer)` | `resolve_implementer`                                                                       |
| `implementerSpellings(implementer)`        | `implementer_spellings`                                                                     |
| `family(model)`, `families(models)`        | `review_family`, `_review_families`                                                         |
| `discovery(options)`                       | `_review_discovery`                                                                         |

Catalog values are the engine's YAML `Map`s, so key order and `__proto__` keys survive as in Python dicts.

Input whose result would depend on Python behaviour that JavaScript cannot reproduce raises `Defer`
(the caller leaves the call to Python): a non-ASCII value where Python calls `casefold()` or
`re.IGNORECASE`, a scalar Python would turn into text with `str()` (a numeric model id), a catalog
shape Python itself fails on, and an unreadable catalog file.

The oracle test (`oracle.process.test.ts`) runs each function and the Python original on the same
corpus and asserts equal results; a case Python rejects must raise `Defer`.

Not in this slice: `exposedModels`, `usableModels`, `authorFloor` and `reviewerFloor`.
`usableModels` runs the whole ranking engine (`_candidate_offers`), so it needs its own port.

Accepted limits:

- An integer above 2^53 in a catalog is read by the shared YAML port (`core/yaml.ts`) as a JavaScript number, so it loses digits that Python keeps. No catalog field is that large.
- `modelSnapshotBase` is internal and is only called with stripped text; Python's `$` would also allow a final newline.
