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

Catalog and group lookups use Python spellings for YAML values and Unicode case folding.
Unreadable catalogs, malformed models and unsupported field shapes raise `Defer` so the caller
can ask Python for its diagnostic. These readers never decide a command exit code.
The differential tests compare the same inputs with the Python functions.

`reviewerFloor` takes the ledger rows the scope yields (`scope.rows`) instead of reading the ledger: the
`_scope_receipts` read belongs to the ledger adapter, and these functions only choose among the rows.
`exposedModels` and `usableModels` resolve global provider alias lists to the shared pool before
evaluating offers. Use `harnessAliases` to project scoped lists first. Inactive scopes do not participate in lookup.
Without a harness, scoped names are a fallback for names outside the global aliases and pool IDs.
Conflicting owners, including collisions with a pool ID, raise `Defer` only when that name is used.
Duplicate IDs raise `DuplicateProviderId`, a `Defer` subclass, when building the view. Worktree advice recommends inspection for duplicates, as Python does.
Unprojected alias maps, harness overlays and pool readers without a harness view still raise `Defer`.

Building blocks of `usableModels` (ported first, called by the later slices):

| Function                                                    | Python                                                          |
| ----------------------------------------------------------- | --------------------------------------------------------------- |
| `parseTime(value, now)`                                     | `parse_time` (epoch milliseconds; `now` carries the UTC offset) |
| `scopeState(scope, now)`, `providerState(assets, pid, now)` | `_scope_state`, `group_state`, `provider_state`                 |
| `modelLock(group, mid, model, now)`                         | `model_lock`                                                    |
| `modelKeys`, `modelGroup`                                   | `_model_keys`, `model_group`                                    |
| `modelPolicy`, `avoidMatch`                                 | `model_policy` (with `restrictive_policy`), `model_avoid_match` |
| `effortsEntry(pool, mid, model, resolve)`                   | `model_efforts_entry`                                           |

`parseTime` converts YAML values to text and reads calendar dates, ISO weeks, compact timestamps,
fractions and UTC offsets. A dashed date ends at 23:59:59 local time. Malformed times have no
reset. Approval expiries require an explicit offset.

`usableModels(catalog, assets, available, now, floor)` (`_usable_review_models`) is the offered models that may
review, in offer order: provider and group quota state, `models.avoid` and pool policy, per-model locks,
coordinator and unrated models, emergency cost, and an effort that reaches the floor (`below_tier: proceed`
retries without a floor). Which effort is picked does not change the list, so only whether one exists is
computed. Pacing and service tiers only describe an offer. Eligibility uses standing emergency
approvals and defers when a decision requires quota headroom or a reset-bound approval.

Accepted limits:

- An integer above 2^53 in a catalog is read by the shared YAML port (`core/yaml.ts`) as a JavaScript number, so it loses digits that Python keeps. No catalog field is that large.
- `modelSnapshotBase` is internal and is only called with stripped text; Python's `$` would also allow a final newline.
