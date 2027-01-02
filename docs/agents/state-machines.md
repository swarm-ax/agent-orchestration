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

Assign one explicit owner to each derived cache, index, or persistent store.
When an existing path belongs to an incompatible format or writer, refuse
before mutating and name the owner's recovery command so one path keeps one
owner (in [`engine/src/idempotency-sqlite.ts`](../../engine/src/idempotency-sqlite.ts),
SQLite refuses a directory and names `unset AO_IDEMPOTENCY_BACKEND and retry`;
in the reverse direction, Python's `os.makedirs` fails with `FileExistsError`
before mutating, without emitting the same advice).

Validate cache identity using the combination of key **and** post-lookup
liveness checks that the contract depends on:

- **Env binding (when the decision depends on caller `env`):** pass an explicit
  caller-supplied `env` into that decision path, bypassing implicit
  `process.env` (this applies to the decision path itself, not every injected
  Git adapter); skip cache reads and writes when `env` is absent (see
  `envDigest` / `stateDigest` in
  [`engine/src/commands/landing/version-observation.ts`](../../engine/src/commands/landing/version-observation.ts)).
- **Schema version (when data persists or is reused across versions):** include
  the schema version in the key or header. In-memory `Map` caches scoped to one
  process omit it.
- **Key plus liveness checks:** bind effective config digests and canonical
  identity to the key, and re-verify dynamic external state after lookup
  before returning a hit (for example, `attrsMatch` re-runs `check-attr` probes
  in `version-observation.ts`; [`engine/src/commands/assets/probe-sampler-claude.ts`](../../engine/src/commands/assets/probe-sampler-claude.ts)
  keys the cache path by canonical realpath and verifies the credential digest
  separately).

Separate memoized derived results from authoritative state:

- **Memoized derived results:** store only decidable outcomes defined by the
  contract. Deterministic negative outcomes (such as `tag: "replay"` with
  `conflict: true` in `saveCache`) are valid results when the contract permits
  them. Recompute transient errors, defers, and unavailable states on the next
  call.
- **Authoritative retry-safety and backoff state:** preserve unfinished
  reservations written before the first effect so interrupted retries refuse
  instead of repeating side effects (see `settle` in
  [`engine/src/idempotency-receipt.ts`](../../engine/src/idempotency-receipt.ts)
  and `locked` + `settle` in `idempotency-sqlite.ts`), and persist rate-limit
  backoff deadlines as wait state (such as HTTP 429 `backoff_until` in
  `probe-sampler-claude.ts`).
- **Advisory peeks vs authoritative checks:** treat lock-free read-only peeks
  as advisory (see the separate peek path in
  [`engine/src/idempotency-store.ts`](../../engine/src/idempotency-store.ts)).
  Re-validate state authoritatively under the owner's lock before mutating.

Derive the cache state × event matrix from each cache's contract as literal
cases in the spec, asserting the exact returned outcome, rerun vs skipped
write, and winning state after lock acquisition. Example matrix by cache kind:

| Cache kind | Cache state | Event | Expected (observable assertion) |
| --- | --- | --- | --- |
| Memoized | empty | lookup | miss; runs computation; stores decidable outcome |
| Memoized | hit (probes match, explicit `env`) | lookup | returns cached outcome; skips computation |
| Memoized | hit (env or config changed) | lookup | miss; recomputes; stores new outcome |
| Memoized | hit (probe digest mismatch) | lookup | miss; recomputes |
| Memoized | hit (probe metadata missing or probe errors) | lookup | miss; recomputes |
| Memoized | any | lookup without explicit `env` (env-dependent path) | bypasses cache; computes; skips write |
| Memoized | any | `unavailable` result | skips store; returns `unavailable` |
| Memoized | any | transient error or `Defer` | skips store; throws the `Defer` or error |
| Memoized | empty | deterministic negative result (`tag: "replay"`, `conflict: true`) | stores result; returns same result on next hit |
| Authoritative | empty | mutate | writes unfinished reservation before first effect; settles result |
| Authoritative | unfinished reservation | retry | refuses retry; preserves reservation; skips effect |
| Authoritative | advisory peek hit; state changed before lock | mutate | re-validates under owner lock; locked state wins |
| Authoritative | incompatible store format | open / write | refuses before mutation; names owner recovery command |
| Backoff | active wait | HTTP 429 | persists `backoff_until` deadline; returns noted wait outcome |

*Done when*: each derived cache or store names one owner, rejects incompatible
owners before mutating, binds every relevant key input and post-lookup liveness
check for its contract, distinguishes memoized results from authoritative
reservations/backoff state, and passes its contract-derived matrix with
executable assertions on outcomes, writes, and winning locked state.

## Shared differential vector corpus

When two implementations or execution modes share a contract (reference oracle
vs port, Node vs native binary, or cache-inactive vs cache-active), exercise
both sides against one shared source of cases and expected outputs. Use JSON
when it preserves inputs cleanly; use raw byte, JSONL, or executable-sequence
fixtures when the contract requires them (for example,
`tests/fixtures/projection/*.jsonl` shared by
[`engine/src/index-store/projection-vectors.test.ts`](../../engine/src/index-store/projection-vectors.test.ts)
and [`tests/test_projection_vectors.py`](../../tests/test_projection_vectors.py),
and the controlled mutation harness in
[`engine/src/commands-dispatch/admission-differential.process.test.ts`](../../engine/src/commands-dispatch/admission-differential.process.test.ts)).

Include in the shared corpus:

- Happy paths for every contract branch.
- Boundary, encoding (including invalid UTF-8, CRLF, and EOF), and error-order
  cases.
- Negative and counterexample tests built from real input shapes for every new
  or changed observable invariant (including regressions discovered during
  review), keeping verification anchored to the contract and tests.

On any divergence, fix the implementation or record **both**:

1. Bounded executable expectations in the relevant comparator protecting both
   the approved difference and surrounding effects (for example,
   [`engine/tooling/parity/twin/rows/select-short-ref.ts`](../../engine/tooling/parity/twin/rows/select-short-ref.ts),
   or [`engine/tooling/parity/observation-exception.ts`](../../engine/tooling/parity/observation-exception.ts)
   with its test).
2. A registry entry in
   [`engine/tooling/parity/deliberate-diffs.json`](../../engine/tooling/parity/deliberate-diffs.json)
   using its existing `gate_exceptions` shape when that parity registry applies.

*Done when*: both sides execute and pass the same shared source of cases, every
new or changed observable invariant has a negative or counterexample test from
real input shapes, and every unfixed divergence has bounded executable
comparator expectations (plus a `deliberate-diffs.json` entry when that parity
registry applies).
