// The inventory of what a ported rule's JSON arguments can hold (#1521 final review F1). The
// asPython guard accepts what JSON.parse yields (null, booleans, finite numbers, strings, dense
// lists and string-keyed maps), which each rule must read as Python reads the same value's JSON
// text, and rejects every other value, wherever it sits.
import assert from "node:assert/strict";
import { test } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import {
  annotateRound,
  checkDivergence,
  checkFinalReview,
  hasFullCoverage,
  recordPatch,
} from "./entry.ts";
import type { PatchHooks, Row } from "./entry.ts";
import { Defer } from "./report-text.ts";
import { A, B, json, python } from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";

const body = String.raw`
cap.cap_command = lambda core, a, ref, repo, *rest: "<cap>"

def final(row, decision, recorded):
    del calls[:]
    try:
        cap.check_result(core, None, row, decision, recorded, None, retry)
    except ValueError as exc:
        return ["invalid", str(exc), list(calls)]
    return ["decided", row["cap_decision"], list(calls)]

OPS = {"final": final}
`;

function final(row: Row, decision: Row, recorded: unknown): unknown {
  const calls: unknown[] = [];
  const retry = (pinned: Row, runs: readonly string[]) =>
    `<retry#${calls.push(json(["retry", pinned, runs])) - 1}>`;
  const answer = checkFinalReview(row, decision, recorded, () => "<cap>", retry);
  return answer.kind === "invalid"
    ? ["invalid", answer.message, calls]
    : ["decided", answer.cap_decision, calls];
}

const reviewed: Row = {
  run_id: "w1",
  repo: "x",
  ref: "main",
  base: A,
  head: B,
  dirty: false,
  role: "reviewer",
  provider: "p",
  model: "m",
  effort: "high",
  result: "clean",
};
const decision: Row = { decision: "final-review", worker_run: "w1", base: A, head: B };

/** Where a value sits; an `exact` place is a decision field, whose numbers must be exact. */
interface Place {
  readonly name: string;
  readonly exact: boolean;
  readonly argument?: true;
  readonly args: (value: unknown) => [Row, Row, unknown];
}
const PLACES: readonly Place[] = [
  {
    name: "a class count",
    exact: true,
    args: (value) => [
      { ...reviewed, result: "findings", finding_classes: { "follow-up": value } },
      decision,
      null,
    ],
  },
  {
    name: "a pinned range item",
    exact: true,
    args: (value) => [{ ...reviewed, base: [A, value] }, { ...decision, base: [A, value] }, null],
  },
  {
    name: "an argument",
    exact: true,
    argument: true,
    args: (value) => [reviewed, decision, value],
  },
  {
    name: "the role",
    exact: false,
    args: (value) => [{ ...reviewed, role: value }, decision, null],
  },
  {
    name: "an unread field",
    exact: false,
    args: (value) => [{ ...reviewed, note: { held: [value] } }, decision, null],
  },
];

/** Accepted: `json` anywhere, `loose` outside decision fields, `argument` as an argument only. */
type Accept = "json" | "loose" | "argument" | "none" | "defer";
const hole: unknown[] = [];
hole.length = 1;
const loop: unknown[] = [];
loop.push(loop);
const ring: Record<string, unknown> = {};
ring.ring = ring;
const shared = { kind: "x" };
const nest = (depth: number): unknown => (depth === 0 ? [] : [nest(depth - 1)]);
class Thing {
  readonly kind = "x";
}
class Items extends Array<unknown> {}

const CASES: readonly (readonly [string, unknown, Accept])[] = [
  ["undefined", undefined, "argument"],
  ["null", null, "json"],
  ["true", true, "json"],
  ["false", false, "json"],
  ["a safe integer", 2, "json"],
  ["0", 0, "json"],
  ["-0", -0, "loose"],
  ["a fraction", 1.5, "loose"],
  ["an integer past 2**53", 2 ** 53, "loose"],
  ["1e21", 1e21, "loose"],
  ["NaN", Number.NaN, "defer"],
  ["Infinity", Infinity, "defer"],
  ["-Infinity", -Infinity, "defer"],
  ["a bigint", 1n, "defer"],
  ["a string", "x", "json"],
  ["the empty string", "", "json"],
  ["a symbol", Symbol("x"), "none"],
  ["a function", () => "x", "none"],
  ["a list", ["x", 1, null], "json"],
  ["the empty list", [], "json"],
  ["a frozen list", Object.freeze(["x"]), "json"],
  ["a list with a hole", hole, "none"],
  ["a list holding undefined", [undefined], "none"],
  ["a list with an extra key", Object.assign(["x"], { extra: 1 }), "none"],
  ["a list with a symbol key", Object.assign(["x"], { [Symbol("x")]: 1 }), "none"],
  ["a list with a hidden item", Object.defineProperty(["x"], 0, { enumerable: false }), "none"],
  ["a list subclass", Items.of("x"), "none"],
  ["a map", { kind: "x", count: 1 }, "json"],
  ["the empty map", {}, "json"],
  ["a map with an index key", { kind: "x", 1: "y" }, "json"],
  ["a map with a __proto__ key", JSON.parse('{"__proto__": 1}'), "json"],
  ["a map with a toJSON value", { toJSON: 1 }, "json"],
  ["a bare map", Object.assign(Object.create(null) as object, { kind: "x" }), "json"],
  ["a frozen map", Object.freeze({ kind: "x" }), "json"],
  ["a map held twice", [shared, { held: shared }], "json"],
  ["a map holding undefined", { kind: undefined }, "none"],
  ["a map with a toJSON method", { toJSON: () => "x" }, "none"],
  [
    "a map with a getter",
    {
      get kind() {
        return "x";
      },
    },
    "none",
  ],
  ["a map with a setter", { set kind(_: unknown) {} }, "none"],
  ["a map with a hidden key", Object.defineProperty({}, "kind", { value: "x" }), "none"],
  ["a map with a symbol key", { [Symbol("x")]: 1 }, "none"],
  ["a map inheriting keys", Object.create({ kind: "x" }) as object, "none"],
  ["a class instance", new Thing(), "none"],
  ["a Date", new Date(0), "none"],
  ["a Map", new Map([["kind", "x"]]), "none"],
  ["a Set", new Set(["x"]), "none"],
  ["a WeakMap", new WeakMap(), "none"],
  ["a WeakSet", new WeakSet(), "none"],
  ["a RegExp", pythonRegex("x"), "none"],
  ["an Error", new Error("x"), "none"],
  ["a typed array", new Uint8Array([1]), "none"],
  ["an ArrayBuffer", new ArrayBuffer(1), "none"],
  ["a DataView", new DataView(new ArrayBuffer(1)), "none"],
  ["a boxed number", Object(1), "none"],
  ["a boxed string", Object("x"), "none"],
  ["a boxed boolean", Object(false), "none"],
  ["a boxed bigint", Object(1n), "none"],
  ["a boxed symbol", Object(Symbol("x")), "none"],
  ["a proxy of a map", new Proxy({ kind: "x" }, {}), "none"],
  ["a proxy of a list", new Proxy(["x"], {}), "none"],
  ["a list in a cycle", loop, "defer"],
  ["a map in a cycle", ring, "defer"],
  ["lists 50 deep", nest(50), "json"],
  ["lists 101 deep", nest(101), "defer"],
];

const hooks: PatchHooks = {
  patchId: () => ({ patch: ["v1", "ff"] }),
  observe: (row) => ({ source: "manual", supplied: row.base }),
  compare: () => ({ kind: "patch-changed" }),
  retry: () => "retry",
};
/** The other guarded rules, each with the value in an unread field of its first argument. */
const RULES: readonly ((value: unknown) => unknown)[] = [
  (value) => annotateRound({ note: value }, [], {}, true, () => false),
  (value) => checkDivergence({ note: value }, [], {}),
  (value) => hasFullCoverage([[0, { note: value }]], A, B),
  (value) => recordPatch({ note: value }, [], true, {}, hooks),
];

void test("the guard accepts parsed JSON only, read as Python reads its text (#1521 final F1)", () => {
  const accepted: [string, unknown][] = [];
  const ops: Op[] = [];
  for (const [name, value, accept] of CASES) {
    const failure = accept === "loose" || accept === "defer" ? Defer : TypeError;
    for (const place of PLACES) {
      const label = `${name} as ${place.name}`;
      const args = place.args(value);
      const ok =
        accept === "json" ||
        (accept === "loose" && !place.exact) ||
        (accept === "argument" && place.argument === true);
      if (!ok) {
        assert.throws(() => final(...args), failure, label);
        continue;
      }
      let actual: unknown;
      try {
        actual = ["ok", final(...args)];
      } catch (error) {
        actual = [error instanceof Defer ? "defer" : "crash", String(error)];
      }
      accepted.push([label, actual]);
      ops.push(["final", ...json(args)]);
    }
    for (const [at, rule] of RULES.entries())
      if (accept === "json" || accept === "loose") rule(value);
      else assert.throws(() => rule(value), failure, `${name} in rule ${at}`);
  }
  // Python reads each accepted value as its JSON text; where Python raises, the port defers.
  const answers = python(body, ops);
  for (const [index, [label, actual]] of accepted.entries()) {
    const want = answers[index] as readonly unknown[];
    if (want[0] === "crash") assert.equal((actual as readonly unknown[])[0], "defer", label);
    else assert.equal(JSON.stringify(actual), JSON.stringify(want.slice(0, 2)), label);
  }
});
