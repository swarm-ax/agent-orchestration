// Differential tests for the pure round rules: orch_review_adjudicate.projected,
// orch_review_cap.numbered_rounds/ordinary_budget, _review_outcome, orch_gate_identity_runs.key/same,
// _review_row_shape, _resolution_target/_resolution_issue/_resolution_source_ready, and
// _validate_resolutions up to the range checks (stubbed in Python, returned in TypeScript).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import fc from "fast-check";

import {
  checkResolutions,
  numberedRounds,
  ordinaryBudget,
  projectedCounts,
  REVIEW_FINDING_CLASSES,
  resolutionIssue,
  resolutionSourceReady,
  resolutionTarget,
  reviewOutcome,
  reviewRowShape,
  runKey,
  sameRun,
} from "./entry.ts";
import type { ReviewOptions, Row } from "./entry.ts";
import { Defer } from "./report-text.ts";
import { assertLinear, counted } from "./turn-harness.process.test.ts";

const root = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const reference = String.raw`
import json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
adjudicate = orch._sibling_module("orch_review_adjudicate")
cap = orch._sibling_module("orch_review_cap")
receipts = orch._sibling_module("orch_review_receipts")
rounds = orch._review_rounds
captured = []
receipts._validate_resolution_ranges = lambda core, repo, row, resolutions, *rest: captured.append(resolutions)
receipts.empty_delta_resolution_action = lambda *args: None

def retry(row, runs):
    return "<retry " + " ".join(runs) + ">"

def resolve(row, n, options, runs, rows):
    del captured[:]
    try:
        receipts._validate_resolutions(core, row, n, options, runs, rows, None, retry, [], None)
    except ValueError as exc:
        return ["invalid", str(exc)]
    return ["resolutions", [[count, prior.get("run_id")] for count, prior in captured[0]]]

def budget(rows, options):
    try:
        answer = cap.ordinary_budget(core, rows, options)
    except ValueError as exc:
        return ["invalid", str(exc)]
    return [answer.count, answer.remaining, answer.phase.name == "CAPPED"]

OPS = {
    "projected": lambda row, options: adjudicate.projected(row, options),
    "numbered": lambda rows, options: [count for count, _ in cap.numbered_rounds(rows, options)],
    "budget": budget,
    "outcome": lambda row, n, options: orch._review_outcome(row, n, options),
    "key": lambda value: orch._runs.key(value),
    "same": lambda left, right: orch._runs.same(left, right),
    "shape": lambda row: bool(rounds._review_row_shape(core, row)),
    "target": lambda row: bool(rounds._resolution_target(core, row)),
    "ready": lambda row, n, options: bool(rounds._resolution_source_ready(core, row, n, options)),
    "issue": lambda source, target, n, options: rounds._resolution_issue(core, source, target, n, options),
    "resolve": resolve,
}

def run(op):
    try:
        return ["ok", OPS[op[0]](*op[1:])]
    except Exception as exc:
        return ["crash", type(exc).__name__]

print(json.dumps([run(op) for op in json.load(sys.stdin)]))
`;

function python(ops: readonly unknown[]): unknown[] {
  const result = spawnSync("python3", ["-c", reference], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", AO_NO_DAEMON: "1", PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify(ops),
    maxBuffer: 256 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as unknown[];
}

const retry = (_row: Row, runs: readonly string[]) => `<retry ${runs.join(" ")}>`;
type Op = readonly [string, ...unknown[]];
const asOptions = (value: unknown) => value as ReviewOptions;
const OPS: Record<string, (...args: unknown[]) => unknown> = {
  projected: (row, options) => projectedCounts(row as Row, asOptions(options)),
  numbered: (rows, options) => numberedRounds(rows as Row[], asOptions(options)),
  budget: (rows, options) => {
    try {
      const { count, remaining, capped } = ordinaryBudget(rows as Row[], asOptions(options));
      return [count, remaining, capped];
    } catch (error) {
      if (error instanceof TypeError) throw error;
      return ["invalid", (error as Error).message];
    }
  },
  outcome: (row, n, options) => reviewOutcome(row as Row, n as number, asOptions(options)),
  key: (value) => runKey(value) ?? null,
  same: (left, right) => sameRun(left, right),
  shape: (row) => reviewRowShape(row as Row),
  target: (row) => resolutionTarget(row as Row),
  ready: (row, n, options) => resolutionSourceReady(row as Row, n as number, asOptions(options)),
  issue: (source, target, n, options) =>
    resolutionIssue(source as Row, target as Row, n as number, asOptions(options)) ?? null,
  resolve: (row, n, options, runs, rows) => {
    const outcome = checkResolutions(
      row as Row,
      n as number,
      asOptions(options),
      runs as string[],
      rows as Row[],
      retry,
    );
    return outcome.kind === "invalid"
      ? ["invalid", outcome.message]
      : ["resolutions", outcome.resolutions.map(([count, prior]) => [count, prior.run_id ?? null])];
  },
};

function local(op: Op): unknown {
  try {
    return ["ok", OPS[op[0]]?.(...op.slice(1))];
  } catch (error) {
    if (error instanceof Defer) return ["defer"];
    return ["crash"];
  }
}

const sha = (char: string) => char.repeat(40);
// Run IDs: a small pool that reuses targets, and a fresh corpus of escapes and unusual separators.
const separators = [" ", "\t", "\n", "\r", "\v", "\x1c", "\x00", "\u2028", "\u00a0", ",", "'", "é"];
const runChar = fc.constantFrom(
  "a",
  "Z",
  "0",
  "%",
  "2",
  "5",
  "4",
  "1",
  "f",
  "/",
  ":",
  ".",
  "_",
  "-",
);
const runId = fc.oneof(
  fc.constantFrom("t1", "t2", "s1", "r1"),
  fc.constantFrom(
    "a%41",
    "%25252541",
    "%2525252541",
    "%2541%",
    "%2",
    "%g1",
    "a".repeat(200),
    "a".repeat(201),
    "\u{1f600}".repeat(100),
    "it's",
    "",
    "%2C",
    "%0A",
    "%20",
  ),
  fc.string({ unit: runChar, maxLength: 12 }),
  fc
    .tuple(fc.string({ unit: runChar, maxLength: 6 }), fc.constantFrom(...separators))
    .map(([text, separator]) => text + separator + text),
);
// Keys an object inherits, or orders apart, in JavaScript; Python reads each as an ordinary key.
const ODD_KEYS = [
  "__proto__",
  "constructor",
  "toString",
  "hasOwnProperty",
  "valueOf",
  "0",
  "length",
];
const classKey = fc.constantFrom(
  ...REVIEW_FINDING_CLASSES,
  ...ODD_KEYS,
  "bogus",
  "",
  "\u{1f600}",
  "\uffff",
);
const count = fc.constantFrom(1, 1, 2, 0, -1, 2 ** 31 - 1, 2 ** 31, true, 1.5, "1", null);
const classes = fc.oneof(
  fc.dictionary(fc.constantFrom(...REVIEW_FINDING_CLASSES), fc.integer({ min: 1, max: 3 }), {
    maxKeys: 3,
  }),
  fc.dictionary(classKey, count, { maxKeys: 3 }),
  fc.constantFrom(null, {}, [], "x", 0),
);
const commit = fc.constantFrom(
  sha("a"),
  sha("b"),
  sha("c"),
  sha("d"),
  "a".repeat(64),
  "abc",
  "",
  null,
);
const optional = <T>(arb: fc.Arbitrary<T>) => fc.option(arb, { nil: undefined });
const rowArb = classes.chain((counts) => {
  const owned =
    typeof counts === "object" && counts !== null && !Array.isArray(counts)
      ? Object.entries(counts).flatMap(([name, n]) =>
          typeof n === "number" && n > 0 && n < 4 ? Array.from({ length: n }, () => name) : [],
        )
      : [];
  const items = fc.subarray(owned).chain((chosen) =>
    fc.tuple(
      ...chosen.map((name, index) =>
        fc.constantFrom("real", "ci", "contrived").map((reach) => ({
          finding_id: `F${index}`,
          original_class: name,
          original_reach: reach,
        })),
      ),
    ),
  );
  return fc.record(
    {
      run_id: fc.oneof(runId, fc.constantFrom(null, 5)),
      result: fc.constantFrom(
        "clean",
        "findings",
        "findings",
        "regression",
        "design-gap",
        "x",
        null,
      ),
      finding_classes: fc.constant(counts),
      items: optional(items),
      _adjudications: optional(
        fc.array(
          fc.record({
            finding_id: fc.constantFrom("F0", "F1", "F9"),
            adjudicated_class: fc.constantFrom(
              "accepted-risk",
              "follow-up",
              "security",
              "",
              ...ODD_KEYS,
            ),
          }),
          { maxLength: 2 },
        ),
      ),
      scope: optional(fc.constantFrom("delta", "merge-resolution", "range-diff", "full", null)),
      delta_from: optional(fc.constantFrom(sha("e"), "", null, "abc")),
      lineage_depth: optional(fc.constantFrom(0, 1, 2, true, 1.5, "1", null)),
      cap_decision: optional(
        fc.constantFrom("land", "close-and-redesign", "final-review", "", null),
      ),
      carb_decision: optional(fc.constantFrom("redesign-required", "ok")),
      _cap_round: optional(fc.integer({ min: 0, max: 5 })),
      base: optional(commit),
      head: optional(commit),
      old_base: optional(commit),
      old_head: optional(commit),
      dirty: optional(fc.constantFrom(false, false, true, null, 0)),
      role: optional(fc.constantFrom("reviewer", "implementer", "orchestrator")),
      unexecuted: optional(
        fc.constantFrom([], ["x"], ["x", "x"], [" x"], ["a,b"], ["\u00e9"], "x"),
      ),
      candidate_manifest_sha256: optional(
        fc.constantFrom("a".repeat(64), "A".repeat(64), sha("a")),
      ),
      resolves: optional(fc.oneof(fc.array(runId, { maxLength: 2 }), fc.constantFrom("t1", [1]))),
      patch_id: optional(fc.constantFrom("p1", "p2", "p3", "", " ", "p1\n", 7, null)),
      budget_key: optional(fc.constantFrom("p1", "k", "")),
      hygiene_delta: optional(fc.constantFrom(true, false, 1)),
      charge_v1: optional(fc.constantFrom(0, 1, true, false, 2, null)),
      preserved_from: optional(fc.constantFrom("p1", "p2", "k", null)),
    },
    { requiredKeys: [] },
  );
});
const optionsArb = fc.record({
  max_rounds: fc.integer({ min: 1, max: 4 }),
  stop_on_regression: fc.boolean(),
  block_followups_before_cap: fc.boolean(),
  after_cap_blocking: fc.subarray([
    "regression-vs-base",
    "security",
    "data-loss",
    "other",
    "follow-up",
  ]),
  round_counting: fc.constantFrom("patch", "patch", "review"),
  block_other_in_delta: optional(fc.constantFrom(true, false, 1, "true")),
});
const rowsArb = fc.array(rowArb, { maxLength: 6 });
const runsArb = fc.array(fc.oneof(runId, runId, fc.constantFrom("t1", "t2")), {
  minLength: 1,
  maxLength: 3,
});
// Half the --resolves cases use a ready source and committed targets so later checks are reached.
const committed = { base: sha("a"), head: sha("b"), dirty: false, role: "reviewer" };
const ranged = [
  "unexecuted",
  "scope",
  "old_base",
  "old_head",
  "delta_from",
  "resolves",
  "cap_decision",
  "candidate_manifest_sha256",
];
const omit = (row: Row) =>
  Object.fromEntries(Object.entries(row).filter(([k]) => !ranged.includes(k)));
const resolveArb = fc
  .tuple(rowArb, rowsArb, runsArb, optionsArb, fc.boolean(), fc.boolean(), fc.boolean())
  .map(([row, rows, runs, options, last, ready, targeted]): Op => {
    const result = row.result === "findings" ? "findings" : "clean";
    const source = ready ? { ...omit(row), ...committed, run_id: "s1", result } : row;
    const targets = rows.map((target, index) => {
      const run = ["t1", "t2", "s1"][index % 3];
      return targeted ? { ...omit(target), ...committed, run_id: run, result: "findings" } : target;
    });
    return ["resolve", source, last ? rows.length + 1 : 1, options, runs, targets];
  });
const sample = <T>(arb: fc.Arbitrary<T>, numRuns: number, seed: number) =>
  fc.sample(arb, { numRuns, seed });
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

// Boundaries: rounds at max-1, max and max+1; run IDs of 200 and 201 characters; nested escapes.
function boundaries(): Op[] {
  const options = { max_rounds: 3, stop_on_regression: true, after_cap_blocking: ["security"] };
  const ops: Op[] = [];
  for (const n of [2, 3, 4])
    for (const counts of [{ hang: 1 }, { "follow-up": 1 }, { other: 1 }, null, {}])
      for (const result of ["clean", "findings", "regression"])
        ops.push(["outcome", { result, finding_classes: counts }, n, options]);
  for (const length of [199, 200, 201])
    for (const text of ["a", "%41", "\u{1f600}"]) ops.push(["key", text.repeat(length)]);
  for (const depth of [3, 4, 5]) ops.push(["key", `%${"25".repeat(depth)}41`]);
  for (const max_rounds of [0, -1, 1, true, "3"])
    ops.push(["budget", [{ patch_id: "a" }], { ...options, max_rounds }]);
  // A capped source with only `other` against each _resolution_issue reason of an earlier target.
  const target = { run_id: "t1", base: sha("a"), head: sha("b"), dirty: false, result: "findings" };
  const source = { ...target, run_id: "s1", head: sha("c"), finding_classes: { other: 1 } };
  const priors = [
    { ...target, finding_classes: { security: 1 } },
    { ...target, result: "design-gap" },
    { ...target, finding_classes: { security: 1 }, carb_decision: "redesign-required" },
    { ...target, finding_classes: { bogus: 1 } },
  ];
  const capped = { ...options, max_rounds: 2, block_followups_before_cap: false };
  for (const prior of priors) ops.push(["resolve", source, 2, capped, ["t1"], [prior]]);
  // Python counts True as 1 and False as 0 when it moves counts.
  const contrived = [{ finding_id: "F1", original_class: "other", original_reach: "contrived" }];
  for (const other of [true, false, 1.5, "1", null])
    for (const extra of [{ delta_from: sha("e") }, { items: contrived }])
      ops.push(["projected", { finding_classes: { other, "follow-up": true }, ...extra }, {}]);
  // An adjudicated class JavaScript keeps apart from the rest: a new numeric-like or inherited key.
  for (const key of ODD_KEYS) {
    const items = [{ finding_id: "F0", original_class: "security" }];
    const adjudicated = [{ finding_id: "F0", adjudicated_class: key }];
    const row = { finding_classes: { security: 2 }, items, _adjudications: adjudicated };
    ops.push(["projected", row, {}]);
  }
  return ops;
}

void test("round rules match the Python oracle on a fresh corpus", () => {
  const ops: Op[] = [
    ...boundaries(),
    ...sample(runId, 600, 617_21).map((value): Op => ["key", value]),
    ...sample(fc.tuple(runId, runId), 300, 617_22).map(([a, b]): Op => ["same", a, b]),
    ...sample(fc.tuple(rowArb, optionsArb), 600, 617_23).map(([r, o]): Op => ["projected", r, o]),
    ...sample(fc.tuple(rowsArb, optionsArb), 400, 617_24).flatMap(([rows, o]): Op[] => [
      ["numbered", rows, o],
      ["budget", rows, o],
    ]),
    ...sample(fc.tuple(rowArb, fc.integer({ min: 0, max: 5 }), optionsArb), 1500, 617_25).map(
      ([r, n, o]): Op => ["outcome", r, n, o],
    ),
    ...sample(rowArb, 800, 617_26).flatMap((r): Op[] => [
      ["shape", r],
      ["target", r],
    ]),
    ...sample(fc.tuple(rowArb, fc.integer({ min: 0, max: 5 }), optionsArb), 500, 617_27).map(
      ([r, n, o]): Op => ["ready", r, n, o],
    ),
    ...sample(
      fc.tuple(rowArb, rowArb, fc.integer({ min: 0, max: 5 }), optionsArb),
      800,
      617_28,
    ).map(([s, t, n, o]): Op => ["issue", s, t, n, o]),
    ...sample(resolveArb, 1500, 617_29),
  ].map(json);
  const expected = python(ops);
  let deferred = 0;
  for (const [index, op] of ops.entries()) {
    const actual = JSON.stringify(local(op));
    if (actual === '["defer"]') {
      deferred++;
      assert.ok(JSON.stringify(op).includes("é"), JSON.stringify(op));
      continue;
    }
    const want = expected[index];
    const crash = Array.isArray(want) && want[0] === "crash";
    assert.equal(actual, JSON.stringify(crash ? ["crash"] : want), JSON.stringify(op));
  }
  assert.ok(deferred < ops.length * 0.1, `${deferred} of ${ops.length} deferred`);
  // The corpus reaches every outcome and message family of the oracle.
  const oracle = JSON.stringify(expected);
  for (const text of [
    "needs a clean or non-blocking result on a committed range to",
    "(block_followups_before_cap is enabled; remaining findings: ",
    "requires an earlier findings run",
    "was recorded after review",
    ": blocking findings require",
    ": outcome redesign requires",
    ": unclassified findings require",
    ": result design-gap requires",
    '["ok",["resolutions",[[',
    '["ok","classify"]',
    '["ok","nonblocking"]',
    "repair Review-options.max_rounds",
    '["crash","KeyError"]',
  ])
    assert.ok(oracle.includes(text), text);
});

void test("the round rules take linear work in rows, items and --resolves values", () => {
  const options: ReviewOptions = {
    max_rounds: 3,
    stop_on_regression: true,
    block_followups_before_cap: false,
    after_cap_blocking: ["security"],
    round_counting: "patch",
  };
  const rows = (n: number): Row[] =>
    Array.from({ length: n }, (_, index) => ({
      run_id: `t${index}`,
      result: "findings",
      finding_classes: { "follow-up": 1 },
      base: sha("a"),
      head: sha("b"),
      dirty: false,
      patch_id: `p${index % 7}`,
    }));
  const items = (n: number) =>
    Array.from({ length: n }, (_, index) => ({
      finding_id: `F${index}`,
      original_class: "other",
      original_reach: "contrived",
    }));
  assertLinear([
    [
      "numbered rounds over n rows",
      (n) => {
        const many = counted(rows(n));
        return () => numberedRounds(many, options);
      },
      200_000,
    ],
    [
      "a run ID of n characters",
      (n) => {
        const run = "%".repeat(n);
        assert.equal(runKey(run), undefined, `a run ID of ${n} characters`);
        return () => runKey(run);
      },
      32 * 2 ** 20,
      // Constant: a run ID over 200 characters is rejected before any scan.
      0,
    ],
    [
      "n contrived items",
      (n) => {
        const many = counted(items(n));
        return () => projectedCounts({ finding_classes: { other: n }, items: many }, {});
      },
      200_000,
    ],
    [
      "n/10 --resolves values over n rows",
      (n) => {
        const many = counted(rows(n));
        const runs = counted(Array.from({ length: n / 10 }, (_, index) => `t${index}`));
        const source = { ...many[0], run_id: "s1", result: "clean", finding_classes: {} };
        const check = checkResolutions(source, n + 1, options, runs, many, retry);
        const found = check.kind === "resolutions" ? check.resolutions : [];
        assert.deepEqual(
          found.map(([, prior]) => prior.run_id),
          Array.from({ length: n / 10 }, (_, index) => `t${index}`),
        );
        return () => checkResolutions(source, n + 1, options, runs, many, retry);
      },
      50_000,
    ],
  ]);
});
