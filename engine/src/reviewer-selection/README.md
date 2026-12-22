# reviewer-selection

TypeScript port of the catalog and model-resolution helpers that reviewer selection uses in Python
(`orch_assets.py`, `orch_assets_models.py`, `orch_dispatch_reviewer.py`). Part of the `ReviewerSelection`
port that the review rounds call (#617, B4).

| Function                                        | Python                                                                                       |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `loadCatalog(catalogPath, assetsPath)`          | `load_catalog_with_local` (bundled catalog plus `catalog.local.yaml`)                        |
| `resolveModel(catalog, spelling)`               | `_catalog_model_resolver(catalog)(spelling)`: the model and whether the match was ambiguous  |
| `resolveImplementer(catalog, implementer)`      | `resolve_implementer`                                                                        |
| `implementerSpellings(implementer)`             | `implementer_spellings`                                                                      |
| `family(model)`, `families(models)`             | `review_family`, `_review_families`                                                          |
| `discovery(options)`                            | `_review_discovery`                                                                          |
| `exposedModels(catalog, assets, offers)`        | `_exposed_review_models`: the catalog model of each offered `provider:model` pair            |
| `authorFloor(...)`                              | `_author_reviewer_floor`: the reviewer floor for a task's complexity, else the author's tier |
| `reviewerComplexity(rows, base?, head?)`        | `reviewer_complexity`: the exact-range reviewer row, else the general one                    |
| `reviewerFloor(catalog, assets, author, scope)` | `reviewer_floor`: `authorFloor` with the complexity recorded for the scope                   |

Catalog values are the engine's YAML `Map`s, so key order and `__proto__` keys survive as in Python dicts.

Input whose result would depend on Python behaviour that JavaScript cannot reproduce raises `Defer`
(the caller leaves the call to Python): a non-ASCII value where Python calls `casefold()` or
`re.IGNORECASE`, a scalar Python would turn into text with `str()` (a numeric model id), a catalog
shape Python itself fails on, and an unreadable catalog file.

The oracle test (`oracle.process.test.ts`) runs each function and the Python original on the same
corpus and asserts equal results; a case Python rejects must raise `Defer`.

`reviewerFloor` takes the ledger rows the scope yields (`scope.rows`) instead of reading the ledger: the
`_scope_receipts` read belongs to the ledger adapter, and these functions only choose among the rows.
`exposedModels` takes the effective assets map and raises `Defer` for a provider with an `aliases` key
or two pools whose IDs match case-insensitively, the two cases where Python's harness view changes
or rejects the pools.

Not in this slice: `usableModels`. It runs the whole ranking engine (`_candidate_offers`, quota,
service tiers, pacing), so it needs its own port.

Accepted limits:

- An integer above 2^53 in a catalog is read by the shared YAML port (`core/yaml.ts`) as a JavaScript number, so it loses digits that Python keeps. No catalog field is that large.
- `modelSnapshotBase` is internal and is only called with stripped text; Python's `$` would also allow a final newline.
