// Shared harness for the reviewer-turn differential tests: the Python oracle runner, recording hooks,
// and the corpus generators (run IDs with legacy spellings and separators, rows, records, variants of
// the same turn, rebase values and peer slots).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import fc from "fast-check";

import { PyOSError, PyValueError } from "../landing/forge/errors.ts";
import { PythonRaises, runKey } from "./entry.ts";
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
def inexact(value):
    if isinstance(value, float):
        return True
    if isinstance(value, int) and not isinstance(value, bool):
        return abs(value) > 2**53 - 1
    if isinstance(value, (list, dict)):
        return any(inexact(item) for item in (value.values() if isinstance(value, dict) else value))
    return False

def run(op):
    flag = ["inexact"] if inexact(op[1:]) else []
    try:
        return ["ok", OPS[op[0]](*op[1:]), *flag]
    except Exception as exc:
        return ["crash", type(exc).__name__, *flag]

print(json.dumps([run(op) for op in json.load(sys.stdin)]))
`;

export type Op = readonly [string, ...unknown[]];

/**
 * Runs `body` (which defines `OPS`) on the ops; each answer is `["ok", value]` or `["crash", type]`,
 * then `"inexact"` when an argument holds a float or an integer past 2**53.
 */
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

// Python subclasses of the classes a port raise names.
const FAMILY: Readonly<Record<string, string>> = {
  FileNotFoundError: "OSError",
  PermissionError: "OSError",
  IsADirectoryError: "OSError",
  NotADirectoryError: "OSError",
  UnicodeError: "ValueError",
  UnicodeDecodeError: "ValueError",
  UnicodeEncodeError: "ValueError",
  JSONDecodeError: "ValueError",
};

/** The Python class a port raise mirrors (a Defer's through its cause), or undefined. */
function mirrored(error: unknown): string | undefined {
  const raised = error instanceof Defer ? error.cause : error;
  if (raised instanceof PythonRaises) return raised.python;
  if (raised instanceof PyOSError) return "OSError";
  if (raised instanceof PyValueError) return "ValueError";
  return undefined;
}

/** A native error's class and the first line of its own message, with local roots elided. */
function nativeText(error: unknown): string {
  try {
    if (!(error instanceof Error)) return typeof error;
    const message: unknown = Reflect.getOwnPropertyDescriptor(error, "message")?.value;
    const line = typeof message === "string" ? (message.split("\n", 1)[0] ?? "") : typeof message;
    return `${error.constructor.name}: ${line.replaceAll(root, "<root>").replaceAll(tmpdir(), "<tmp>")}`;
  } catch {
    // A getter or a proxy trap threw: the error still never matches.
    return "an error the diagnostic cannot read";
  }
}

/** The port's answer: its value, the Python class it raises, a defer, or a native error. */
function answer(run: () => unknown): readonly unknown[] {
  try {
    return ["ok", run()];
  } catch (error) {
    const raised = mirrored(error);
    if (raised !== undefined) return ["crash", raised];
    if (error instanceof Defer) return ["defer"];
    return ["native", nativeText(error)];
  }
}

/**
 * Compares the port with the oracle op by op. A crash must raise the class Python raises (a Defer
 * carries it as its cause), whatever the arguments; a defer matches only where the oracle returns,
 * counted unless the oracle's arguments are inexact; a native error never matches. Checks that the
 * oracle's answers reach every listed message family.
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
    const actual = answer(() => local[op[0]]?.(...op.slice(1)));
    const want = expected[index] as readonly unknown[];
    const crash = want[0] === "crash";
    if (actual[0] === "defer" && !crash) {
      if (want.at(-1) !== "inexact") deferred++;
      continue;
    }
    const wanted = crash ? ["crash", FAMILY[want[1] as string] ?? want[1]] : want.slice(0, 2);
    assert.equal(JSON.stringify(actual), JSON.stringify(wanted), JSON.stringify(op));
  }
  assert.ok(deferred < ops.length * 0.02, `${deferred} of ${ops.length} deferred`);
  const oracle = JSON.stringify(expected);
  for (const text of families) assert.ok(oracle.includes(text), text);
}

export interface Recorded {
  readonly calls: unknown[][];
  readonly hooks: TurnHooks;
}

/** Hooks that answer from `state` and record each call into `calls` as the Python stubs do. */
export function recorder(
  state: Readonly<Record<string, unknown>> = {},
  calls: unknown[][] = [],
): Recorded {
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
      bindCandidate: (record, previous) => (
        note(["bindCandidate", record, previous]),
        state.bound as Row | string
      ),
      mergeRequest: (record) => (
        note(["mergeRequest", record]),
        state.merge as readonly [unknown, unknown] | string
      ),
      sameTarget: () => (note(["sameTarget"]), state.target as boolean | string),
    },
  };
}

export { assertLinear, counted } from "./work.process.test.ts";
export type { Shape } from "./work.process.test.ts";

export const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
/** Mostly `value`, sometimes one of `others`. */
export const mostly = <T>(value: T, ...others: T[]): fc.Arbitrary<T> =>
  fc.oneof(
    { weight: 14, arbitrary: fc.constant(value) },
    { weight: 2, arbitrary: fc.constantFrom(...others) },
  );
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
// Keys an object inherits, or orders apart, in JavaScript; Python reads each as an ordinary key.
export const ODD_KEYS = [
  "__proto__",
  "constructor",
  "toString",
  "hasOwnProperty",
  "valueOf",
  "0",
  "1",
  "length",
];
/** `{ [key]: value }` as an own key, `__proto__` included (JSON.parse never sets a prototype). */
export const own = (key: string, value: unknown): Row =>
  JSON.parse(`{${JSON.stringify(key)}:${JSON.stringify(value)}}`) as Row;
export const odd = rarely(
  fc.tuple(fc.constantFrom(...ODD_KEYS), fc.constantFrom<unknown>("a", 1, null, ["r1"], {})),
);
const withOdd = (row: Row, extra: [string, unknown] | undefined): Row =>
  extra === undefined ? row : { ...row, ...own(...extra) };
export const classes = fc.constantFrom(
  null,
  {},
  own("constructor", 1),
  { ...own("__proto__", 1), "follow-up": 1 },
  { "0": 1, "follow-up": 1 },
  { toString: 1, security: 1 },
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
    items: fc.constantFrom(
      [],
      [{ finding_id: "F1", original_class: "other" }],
      [{ finding_id: "F1", original_class: "constructor" }],
    ),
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
    odd,
  )
  .map(([fields, run, name, repo, resolves, exact, decided, checkout, extra]) =>
    withOdd(
      {
        event: "review-round",
        run_id: run,
        ref: name,
        repo,
        ...fields,
        resolves,
        exact_run: exact,
        cap_decision: decided,
        checkout_head: checkout,
      },
      extra,
    ),
  );
export const recordArb = fc
  .tuple(
    evidence,
    runId,
    ref,
    optional(fc.subarray(["r1", "r2", "r%31", "bad id", "r3"], { minLength: 1 })),
    fc.constantFrom(...Array.from({ length: 16 }, () => undefined), false, 0, true),
    odd,
  )
  .map(([fields, run, name, resolves, candidate, extra]) =>
    withOdd(
      {
        event: "review-round",
        run_id: run,
        repo: "x",
        ref: name,
        ...fields,
        resolves,
        _candidate: candidate,
      },
      extra,
    ),
  );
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
