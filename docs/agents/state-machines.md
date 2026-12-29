# State machines

## Transition table

Define one transition table per lifecycle. Enumerate the states and events
and require a cell for every pair. In TypeScript, use `as const` with
`satisfies` to preserve literals and check coverage. Use the language's
equivalent exhaustive representation elsewhere.

Return a typed error for an illegal transition and leave the state intact.
Encode an intentional self-transition as the destination state.

```ts
type State = 'idle' | 'running';
type Event = 'start' | 'finish';

const transitions = {
  idle: { start: 'running', finish: null },
  running: { start: null, finish: 'idle' },
} as const satisfies Record<State, Record<Event, State | null>>;

function transition(state: State, event: Event) {
  const next = transitions[state][event];
  if (next === null) {
    return { ok: false, error: 'illegal-transition', state, event } as const;
  }
  return { ok: true, state: next } as const;
}
```

## Spec

Write the full state × event matrix as literal cases in the spec. Derive
expected results from the lifecycle contract and exercise the public
transition entry point.

| State | Event | Expected |
| --- | --- | --- |
| idle | start | running |
| idle | finish | illegal-transition |
| running | start | illegal-transition |
| running | finish | idle |

Verify that rejected events preserve the current state. For admission
decisions, apply the [fail-closed rule](../../CODING_STANDARDS.md#fail-closed-admission).

## Single-owner cache

### Ownership, identity, and state classes

Assign one store owner per durable path or format. When two stores share a
path with incompatible shapes, fail closed before writing: SQLite receipts in
`engine/src/idempotency-sqlite.ts` refuse a directory at `.idempotency`, while
`skills/agent-orchestration/scripts/orch_idempotency.py` calls `os.makedirs` on
that path.

Separate **memoized derived results** from **authoritative state**:

- **Memoized derived results** can be dropped and recomputed safely. Valid
  deterministic negatives are cacheable results—for example,
  `VersionReplay` with `tag: "replay"` and `conflict: true` in
  `engine/src/commands/landing/version-observation.ts`—while `Unavailable`
  (`outcome.tag !== "replay"`) is skipped by `saveCache`.
- **Authoritative state** carries retry, conflict, or cooldown obligations
  that survive cache drops: unfinished reservations in
  `engine/src/idempotency-receipt.ts` and `engine/src/idempotency-sqlite.ts`,
  and `backoff_until` written after HTTP 429 in
  `engine/src/commands/assets/probe-sampler-claude.ts`.

Define the cache identity contract across two stages—**lookup key** inputs
that identify an entry and **post-lookup liveness checks** that revalidate
external state before returning a hit:

- **Lookup key:** hash stable identifying inputs—for example, `replayKey` in
  `version-observation.ts` includes objects, target, options, and the
  config/env digest.
- **Env binding:** hash environment inputs only on env-dependent decision
  paths. `envDigest` and `stateDigest` in `version-observation.ts` run only
  when `this.env !== undefined`, scoping the cost away from unrelated injected
  Git adapters.
- **Schema version:** version persisted or cross-version caches; keep
  in-memory `Map` caches (such as `ReplayCache`) unversioned.
- **Post-lookup hit validation:** re-check decision inputs stored outside the
  key before returning a hit. `attrsMatch` in `version-observation.ts` re-runs
  recorded `check-attr` probes after `replayCache.get(key)` and treats a
  missing or mismatched probe as a miss.
- **Write binding (distinct from hit validation):** guard cache writes so
  only a request whose identity remains bound overwrites cached state.
  `stillBound()` in `probe-sampler-claude.ts` guards both HTTP 200
  `saveCache` and HTTP 429 `rewriteCache` calls. On disk reads, `readCache` and
  `evaluateCaches` in `engine/src/commands/assets/probe-claude-cache.ts`
  enforce TTL/window freshness and reject entries reflecting the current token
  (no stored digest comparison). Separately, `wrapPlan` in
  `engine/src/commands/assets/probe-targets.ts` re-checks `verifyToken()`
  against `tokenDigest` before using a cached public Claude result; `realId`
  falls back to `dir.lexical` when `tryRealpath(dir.open)` fails.
- **Advisory peek vs lock:** any read before acquiring a lock is an **advisory
  peek**. On lock-acquired or mutating paths, re-read authoritative state under
  the lock before writing or replaying—as `fileFlock` in
  `engine/src/idempotency-store.ts` peeks via `admission`/`standing` and
  `settle` in `idempotency-receipt.ts` re-reads under the key lock. Keep
  `fileFlock`'s lock-free preliminary read-only revalidation branch intact when
  no lock file exists: it decides whether to defer to Python before creating
  the lock file, creating it only afterward during cleanup if needed.

### Contract-derived cache matrix

Derive a test matrix from the cache contract. For each row, assert the
observable outcome, whether work reran vs wrote, and the winning state under
lock after any advisory peek. Example rows from the caches above:

| Condition | Expected outcome | Work / write |
| --- | --- | --- |
| Cold entry | Computed result returned (or deferred/unavailable if gate/replay stops) | Reevaluates from the miss path; writes only when recomputation yields a cacheable result (`tag: "replay"`, including `conflict: true`) with a valid digest |
| Valid hit with matching post-lookup probe (`attrsMatch` true) | Cached result returned | Skips recompute and write |
| Recoverable invalid probe (missing metadata, digest change, or ordinary non-timeout Git error) | `attrsMatch` returns `false` (miss) | Reevaluates from the miss path; writes only if recomputation yields a cacheable result with a valid digest (`requireIsolatedReplay` may defer and `runMergeTree` may return `Unavailable` without storing) |
| Git timeout (`GIT_TIMEOUT_CODE`) during hit revalidation | `rawGit` throws `Defer("git timed out")` before `attrsMatch` returns `false` | Exits `cacheHit`; no recompute, no write |
| Env or config change on an env-dependent path (`this.env !== undefined`) | Key miss via `stateDigest` | Reevaluates under the new key; writes only if recomputation yields a cacheable result with a valid digest |
| Read policy selects an active backoff (active legacy cooldown in `evaluateCaches`, or canonical `backoff_until` when no valid within-TTL non-`fresh` hit wins) | `checkCaches` returns active wait note | **0** HTTP requests; no cache write |
| HTTP 429 response after request | `settle` returns wait note | Persists `backoff_until` via `rewriteCache` only when `stillBound()` is true and a writable cache path exists; otherwise returns the note with no write |
| State changes between advisory peek and lock acquisition (mutating / locked path) | Winning state is the locked re-read in `settle` | Applies conflict, replay, or rerun from the locked read |

*Done when*: every cache contract has one owner per durable path, separates
memoized results from authoritative state, matches key/validation/write-binding
scopes to its code path, and covers its applicable matrix rows with observable
outcome, rerun/write, and locked-state assertions.

## Shared differential vector corpus

### Corpus format and parity

Keep cross-implementation test inputs in one shared corpus so both runners
exercise the same bytes and sequences. Match the format to the interface under
test: JSON, JSONL, raw bytes, or executable command sequences.

Examples in this repository:

- `tests/fixtures/projection/*.jsonl` shared by
  `engine/src/index-store/projection-vectors.test.ts` and
  `tests/test_projection_vectors.py` (including CRLF/trailing-newline byte
  variants).
- Executable mutation sequences in
  `engine/src/commands-dispatch/admission-differential.process.test.ts` testing
  `fast(S0 -> S1) == fresh(S1)` against `orch.py`.

### Invariant-driven counterexamples

Add negative and counterexample cases for every new or changed observable
invariant (boundary inputs, identity/account switches, invalid encodings,
timeout vs recoverable error, unavailable cache paths), derived directly from
the contract.

### Deliberate differences

Pair every deliberate divergence with a bounded executable comparator
expectation that pins both answers and protected side effects. Add an entry in
`engine/tooling/parity/deliberate-diffs.json` for exceptions covered by that
registry:

- `engine/tooling/parity/twin/rows/select-short-ref.ts` pins Python's
  dispatch/ledger append and the engine's hold with zero writes for
  `D-3391-short-ref`.
- `engine/tooling/parity/observation-exception.ts` defines the executable rule
  for `D-908-observation-only`.
- Suites such as `engine/src/outcomes/refusals.process.test.ts` assert scoped
  intentional diffs directly when outside `deliberate-diffs.json`.

*Done when*: shared vectors match the interface format (JSON, JSONL, raw
bytes, or executable sequences), every new or changed observable invariant has
a counterexample case, every deliberate divergence has a bounded executable
comparator expectation pinning answers and protected effects, and each
registry-covered exception has an entry in `deliberate-diffs.json`.
