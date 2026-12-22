// Shared harness for the reviewer-turn differential tests: the Python oracle runner, recording hooks,
// and the corpus generators (run IDs with legacy spellings and separators, rows, records, variants of
// the same turn, rebase values and peer slots).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import fc from "fast-check";

import { runKey } from "./entry.ts";
import type { Row, TurnHooks } from "./entry.ts";
import { Defer } from "./report-text.ts";

/** The repository root, where the Python oracle runs. */
export const root = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const prelude = String.raw`
import copy, datetime, json, os, sys, tempfile, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
mod = core._sibling_module
rounds = mod("orch_review_rounds")
cap = mod("orch_review_cap")
calls = []

def note(name, value, *args):
    calls.append([name, *copy.deepcopy(args)])
    return value

def retry(row, runs):
    note("retry", None, row, list(runs))
    return f"<retry#{len(calls) - 1}>"

`;
const main = String.raw`
def run(op):
    try:
        return ["ok", OPS[op[0]](*op[1:])]
    except Exception as exc:
        return ["crash", type(exc).__name__]

print(json.dumps([run(op) for op in json.load(sys.stdin)]))
`;

export type Op = readonly [string, ...unknown[]];

/** Runs `body` (which defines `OPS`) on the ops; each answer is `["ok", value]` or `["crash", type]`. */
export function python(body: string, ops: readonly Op[]): unknown[] {
  const result = spawnSync("python3", ["-c", prelude + body + main], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", AO_NO_DAEMON: "1", PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify(ops),
    maxBuffer: 256 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as unknown[];
}

/**
 * Compares the port with the oracle op by op (a crash matches any crash, a non-sentinel defer is
 * skipped and counted) and checks that the oracle's answers reach every listed message family.
 */
export function compare(
  ops: readonly Op[],
  local: Record<string, (...args: unknown[]) => unknown>,
  body: string,
  families: readonly string[],
): void {
  const expected = python(body, ops);
  let deferred = 0;
  for (const [index, op] of ops.entries()) {
    let actual: unknown;
    try {
      actual = ["ok", local[op[0]]?.(...op.slice(1))];
    } catch (error) {
      actual = error instanceof Defer ? ["defer"] : ["crash"];
    }
    if (JSON.stringify(actual) === '["defer"]') {
      deferred++;
      continue;
    }
    const want = expected[index];
    const crash = Array.isArray(want) && want[0] === "crash";
    assert.equal(
      JSON.stringify(actual),
      JSON.stringify(crash ? ["crash"] : want),
      JSON.stringify(op),
    );
  }
  assert.ok(deferred < ops.length * 0.02, `${deferred} of ${ops.length} deferred`);
  const oracle = JSON.stringify(expected);
  for (const text of families) assert.ok(oracle.includes(text), text);
}

export interface Recorded {
  readonly calls: unknown[][];
  readonly hooks: TurnHooks;
}

/** Hooks that answer from `state` and record each call as the Python stubs do. */
export function recorder(state: Readonly<Record<string, unknown>> = {}): Recorded {
  const calls: unknown[][] = [];
  const note = (call: unknown[]) => calls.push(JSON.parse(JSON.stringify(call)) as unknown[]) - 1;
  return {
    calls,
    hooks: {
      retry: (row, runs) => `<retry#${note(["retry", row, runs])}>`,
      checkoutHead: () => (note(["checkoutHead"]), state.checkout as string | undefined),
      historyContext: () => (note(["historyContext"]), { ...(state.context as Row) }),
      implementerRuns: () => (note(["implementerRuns"]), new Set(state.implementers as string[])),
      fullCoverage: (earlier, base, delta) => (
        note(["fullCoverage", earlier, base, delta]),
        state.coverage as boolean
      ),
      shadowMatch: (_row, admitted) => admitted,
    },
  };
}

// A full collection before each batch, so no batch pays for garbage an earlier batch left.
setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;

/** Process CPU milliseconds (all threads, its own GC included) of `runs` calls of `run`. */
function cpuMs(run: () => unknown, runs: number): number {
  collect();
  const started = process.cpuUsage();
  for (let call = 0; call < runs; call++) run();
  const { user, system } = process.cpuUsage(started);
  return (user + system) / 1000;
}
const median = (values: number[]) => values.sort((left, right) => left - right)[2] ?? 0;

/** A named input shape: `make(n)` builds the input of size `n` and returns the timed call. */
export type Shape = readonly [name: string, make: (n: number) => () => unknown, n: number];

// Tolerance. Work at a size is its median batch minus the median batch at n/256, which cancels fixed
// per-call costs, so there is no additive slack. From n/4 to n, linear work grows about 4x, n log n
// about 4.5-5x, n^1.5 8x and n^2 16x. Memory-bound linear work (hash tables, rows that outgrow a CPU
// cache) costs more per item as it grows: measured up to 6.2x under load. So growth of RATIO (about
// n^1.4) or more fails. A quadratic term next to linear work fails once it is about 57% of the work
// at n; an extra scan on every 48th of 200k list items was about 90% of it and grew 11.8x. A smaller
// quadratic term passes: no growth ratio can see it. Growth from RATIO up to twice RATIO is measured
// three times and judged by its median, so one load spike does not fail a linear shape; faster growth
// fails at once. Each batch repeats the call until the n/4 batch takes BATCH_MS of CPU, so timer and
// scheduler noise stay small next to the work. Below MIN_WORK_MS of work at n/4 a ratio means
// nothing, so the work at n must stay below MIN_WORK_MS too (a constant cost), else the shape must
// grow n.
const RATIO = 7;
const BATCH_MS = 40;
const MIN_WORK_MS = 20;
/** A second guard for pathological machines: one call at size n may take at most this much CPU. */
const CAP_MS = 4000;

interface Growth {
  /** CPU milliseconds of work in one batch at n/4 and at n, after the n/256 batch. */
  readonly small: number;
  readonly large: number;
  readonly ratio: number;
  /** CPU milliseconds of one call at n. */
  readonly call: number;
}

/** Work growth of `make` from n/4 to n, and the CPU of one call at n. */
function growth(make: (n: number) => () => unknown, n: number): Growth {
  const calls = [Math.max(1, Math.floor(n / 256)), Math.floor(n / 4), n].map(make);
  const [tiny, small, large] = calls as [() => unknown, () => unknown, () => unknown];
  for (const call of calls) call();
  let runs = 1;
  while (cpuMs(small, runs) < BATCH_MS && runs < 1 << 20) runs *= 2;
  // Five interleaved rounds, so a load spike reaches every size alike.
  const batches: [number[], number[], number[]] = [[], [], []];
  for (let round = 0; round < 5; round++)
    for (const [at, call] of [tiny, small, large].entries()) batches[at]?.push(cpuMs(call, runs));
  const [base, low, high] = batches.map(median) as [number, number, number];
  return {
    small: low - base,
    large: high - base,
    ratio: (high - base) / (low - base),
    call: high / runs,
  };
}

/** The growth of a shape, measured again when it falls in the band one load spike can reach. */
function judged(make: (n: number) => () => unknown, n: number): Growth {
  const first = growth(make, n);
  if (first.small < MIN_WORK_MS || first.ratio < RATIO || first.ratio >= 2 * RATIO) return first;
  const all = [first, growth(make, n), growth(make, n)].sort(
    (left, right) => left.ratio - right.ratio,
  );
  return all[1] ?? first;
}

/** Each shape grows at most like n log n from n/4 to n (see RATIO). */
export function assertLinear(shapes: readonly Shape[]): void {
  for (const [name, make, n] of shapes) {
    const { small, large, ratio, call } = judged(make, n);
    const shown = `${name}: ${large.toFixed(1)} ms of work at ${n}, ${small.toFixed(1)} ms at ${Math.floor(n / 4)}`;
    if (small < MIN_WORK_MS)
      assert.ok(large < MIN_WORK_MS, `${shown}: too little work at n/4 to judge growth; grow n`);
    else assert.ok(ratio < RATIO, `${shown}: grew ${ratio.toFixed(1)}x (limit ${RATIO}x)`);
    assert.ok(
      call < CAP_MS,
      `${shown}: one call took ${Math.round(call)} ms of CPU (cap ${CAP_MS} ms)`,
    );
  }
}

export const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
export const sample = <T>(arb: fc.Arbitrary<T>, size: number, seed: number): T[] =>
  fc.sample(arb, { numRuns: size, seed });
export const sha = (char: string): string => char.repeat(40);
export const [A, B, C, D] = [sha("a"), sha("b"), sha("c"), sha("d")];
const optional = <T>(arb: fc.Arbitrary<T>) => fc.option(arb, { nil: undefined });
export const rarely = <T>(arb: fc.Arbitrary<T>): fc.Arbitrary<T | undefined> =>
  fc.oneof({ weight: 5, arbitrary: fc.constant(undefined) }, { weight: 1, arbitrary: arb });
// Run IDs: a reused pool with legacy percent spellings of r1, and a fresh corpus of separators.
export const runId = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom("r1", "r2", "r%31", "r%2531", "r%252531", "w1") },
  {
    weight: 1,
    arbitrary: fc.constantFrom(
      "r/1",
      "r%2F1",
      "r%2f1",
      "R1",
      "bad id",
      "",
      "%zz",
      "r1\n",
      "r1\u2028",
      "a".repeat(200),
      "a".repeat(201),
      "r:1.a_b-c",
    ),
  },
);
export const classes = fc.constantFrom(
  null,
  {},
  { "follow-up": 1 },
  { "accepted-risk": 2 },
  { security: 1 },
  { other: 1, "follow-up": 1 },
  { hang: 1 },
  ["follow-up"],
  ["ci-fail"],
  "follow-up",
  "xdata-lossx",
  "",
);
const evidence = fc.record(
  {
    base: fc.constantFrom(A, B, D, null, 0, ""),
    head: fc.constantFrom(A, B, C, null, ""),
    dirty: fc.constantFrom(false, false, true, 0, null),
    delta_from: fc.constantFrom(C, D, null, ""),
    scope: fc.constantFrom("range-diff", "merge-resolution", "", null),
    old_base: fc.constantFrom(C, D),
    old_head: fc.constantFrom(C, D),
    result: fc.constantFrom("clean", "findings", "findings", "regression", "design-gap", ""),
    finding_classes: classes,
    unexecuted: fc.constantFrom([], ["check a"]),
    items: fc.constantFrom([], [{ finding_id: "F1", original_class: "other" }]),
    risk: fc.constantFrom("high", "low"),
    charge: fc.constantFrom(1, true, 0, false),
  },
  { requiredKeys: [] },
);
const ref = fc.constantFrom("main", "main", "old", "feat/x");
export const rowArb = fc
  .tuple(
    evidence,
    runId,
    ref,
    fc.constantFrom("x", "y"),
    optional(fc.constantFrom([], ["r1"], ["r%31", "r2"], [null], "r1")),
    optional(fc.constantFrom(true, 1, false)),
    fc.constantFrom(...Array.from({ length: 12 }, () => undefined), "land"),
    optional(fc.constantFrom(A, "")),
  )
  .map(([fields, run, name, repo, resolves, exact, decided, checkout]) => ({
    event: "review-round",
    run_id: run,
    ref: name,
    repo,
    ...fields,
    resolves,
    exact_run: exact,
    cap_decision: decided,
    checkout_head: checkout,
  }));
export const recordArb = fc
  .tuple(
    evidence,
    runId,
    ref,
    optional(fc.subarray(["r1", "r2", "r%31", "bad id", "r3"], { minLength: 1 })),
    fc.constantFrom(...Array.from({ length: 16 }, () => undefined), false, 0, true),
  )
  .map(([fields, run, name, resolves, candidate]) => ({
    event: "review-round",
    run_id: run,
    repo: "x",
    ref: name,
    ...fields,
    resolves,
    _candidate: candidate,
  }));
// A row of the same turn: unchanged, with a field dropped, nulled or changed, or a legacy spelling.
export const variant = (record: Row): fc.Arbitrary<Row> =>
  fc
    .tuple(
      fc.constantFrom("same", "drop", "null", "change", "resolves", "spelled", "classes"),
      fc.constantFrom(...Object.keys(record).filter((key) => key !== "event")),
      fc.constantFrom(A, C, "clean", 1, true, ["r1"]),
    )
    .map(([kind, key, value]): Row => {
      const { [key]: _dropped, ...rest } = record;
      if (kind === "drop") return rest;
      if (kind === "null") return { ...record, [key]: null };
      if (kind === "change") return { ...record, [key]: value };
      if (kind === "resolves") return { ...record, resolves: ["r1"] };
      if (kind === "classes") return { ...record, finding_classes: { "follow-up": 1 } };
      if (kind === "spelled") return { ...record, run_id: "r%31" };
      return record;
    });
export const rebaseValue = fc.oneof(
  fc.constantFrom(C, D, C.toUpperCase(), "e".repeat(64), "c".repeat(39), "c".repeat(41)),
  fc.constantFrom("c".repeat(63), "c".repeat(65), B, "..", "", "x", `\u2025${C}`),
  fc
    .tuple(
      fc.constantFrom(A, D, "", "X", "a..b"),
      fc.constantFrom("..", "...", "....", " ..", ".. ", "..\n", "..\t"),
      fc.constantFrom(C, D, B, "", `..${C}`),
    )
    .map((parts) => parts.join("")),
);

/**
 * Peers keyed by `(ref, run key)` as Python's dict keeps them: first position, last value. A container
 * ref is unhashable, so `_review_rows` raises before any turn rule runs (the B4f adapter defers).
 */
export function peerSlots(rows: readonly Row[]): [unknown, string | null, Row][] {
  const slots = new Map<string, [unknown, string | null, Row]>();
  for (const row of rows) {
    if (typeof row.ref === "object" && row.ref !== null) continue;
    const slot: [unknown, string | null, Row] = [row.ref ?? null, runKey(row.run_id) ?? null, row];
    slots.set(JSON.stringify(slot.slice(0, 2)), slot);
  }
  return Array.from(slots.values());
}
