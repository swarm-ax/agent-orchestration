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
`exposedModels` and `usableModels` resolve global provider alias lists to the shared pool before
evaluating offers. They raise `Defer` for `harnesses`, per-harness alias maps, invalid or duplicate
aliases, aliases that collide with a pool ID, and duplicate pool IDs. Alias and ID comparisons
are case-insensitive.

Building blocks of `usableModels` (ported first, called by the later slices):

| Function                                                    | Python                                                          |
| ----------------------------------------------------------- | --------------------------------------------------------------- |
| `parseTime(value, now)`                                     | `parse_time` (epoch milliseconds; `now` carries the UTC offset) |
| `scopeState(scope, now)`, `providerState(assets, pid, now)` | `_scope_state`, `group_state`, `provider_state`                 |
| `modelLock(group, mid, model, now)`                         | `model_lock`                                                    |
| `modelKeys`, `modelGroup`                                   | `_model_keys`, `model_group`                                    |
| `modelPolicy`, `avoidMatch`                                 | `model_policy` (with `restrictive_policy`), `model_avoid_match` |
| `effortsEntry(pool, mid, model, resolve)`                   | `model_efforts_entry`                                           |

`parseTime` reads `YYYY-MM-DD`, `YYYY-MM-DD[T ]HH:MM[:SS[.fff]]` and `Z` or `±HH:MM` offsets; any other
shape that holds a digit (basic format, longer fractions, out-of-range clock fields), and any value that is
not text, raises `Defer`. `quota.process.test.ts` pins the exact list of shapes left to Python.

`usableModels(catalog, assets, available, now, floor)` (`_usable_review_models`) is the offered models that may
review, in offer order: provider and group quota state, `models.avoid` and pool policy, per-model locks,
coordinator and unrated models, emergency cost, and an effort that reaches the floor (`below_tier: proceed`
retries without a floor). Which effort is picked does not change the list, so only whether one exists is
computed. Pacing, service tiers and reset times only describe an offer and are not computed. `Defer` (the
caller leaves the call to Python): non-empty `approved_emergency`, a pool with `service_tier: fast`, and the
cases the earlier slices defer (unsupported aliases, duplicate pool IDs, non-ASCII text, unusual timestamps). It runs the whole ranking engine (`_candidate_offers`, quota,
service tiers, pacing), so it needs its own port.

Accepted limits:

- An integer above 2^53 in a catalog is read by the shared YAML port (`core/yaml.ts`) as a JavaScript number, so it loses digits that Python keeps. No catalog field is that large.
- `modelSnapshotBase` is internal and is only called with stripped text; Python's `$` would also allow a final newline.
