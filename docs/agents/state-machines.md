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
owner (see
[`engine/src/idempotency-sqlite.ts`](../../engine/src/idempotency-sqlite.ts)).

Bind every cache key to the full decision input:

- Pass an explicit caller-supplied `env` when a port carries one, bypassing
  implicit `process.env` reads; skip cache reads and writes when `env` is
  absent (see
  [`engine/src/commands/landing/version-observation.ts`](../../engine/src/commands/landing/version-observation.ts)).
- Include effective config digests, schema version, and every dynamic input
  that changes the decision (such as attributes, canonical realpath, or
  credential binding).

Enforce fail-closed invalidation and negative-result discipline:

- Re-verify stored dynamic probe digests (for example, `check-attr` outputs)
  before returning a hit. Treat a missing or mismatched probe as a miss and
  recompute.
- Store only committed, decidable outcomes. Recompute transient errors,
  defers, and unavailable states on the next call.
- Treat lock-free read-only peeks as advisory. Re-validate state
  authoritatively under the owner's lock before mutating (as `settle` does
  under `locked`).

Write the cache state × event matrix as literal cases in the spec:

| Cache state | Event | Expected |
| --- | --- | --- |
| empty | lookup | miss; compute |
| hit (probes match, explicit `env`) | lookup | return cached outcome |
| hit (probe digest mismatch) | lookup | miss; recompute |
| any | lookup without explicit `env` | bypass cache; compute |
| any | transient error / defer / unavailable | skip store; return or throw |
| incompatible store format | open / write | refuse before mutation; name recovery |
| advisory peek hit | mutate | re-validate under owner lock, then settle |

*Done when*: each derived cache or store names one owner, rejects incompatible
owners before mutating, hashes explicit `env` plus every dynamic input into its
key, re-verifies probes on hit, skips negative outcomes, and passes the literal
matrix above.

## Shared differential vector corpus

When two implementations or execution modes share a contract (reference oracle
vs port, Node vs native binary, or cache-inactive vs cache-active), exercise
both sides against one shared JSON vector corpus.

Include in the corpus:

- Happy paths for every contract branch.
- Boundary, encoding, and error-order cases.
- Counterexample vectors built from real input shapes for every
  reviewer-prescribed rule, verifying the rule directly.

On any divergence, fix the implementation or record the deliberate difference
in
[`engine/tooling/parity/deliberate-diffs.json`](../../engine/tooling/parity/deliberate-diffs.json)
using its existing `gate_exceptions` shape (when the parity registry applies).

*Done when*: both sides execute and pass the single JSON vector corpus, every
reviewer-prescribed rule has a counterexample vector from real input shapes, and
every unfixed divergence is recorded in the parity registry.
