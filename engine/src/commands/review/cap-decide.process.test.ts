// Differential test against the Python oracle for A4a and A4b (#617): the corpus and its edges for
// `review-round --cap` and `--close-and-redesign` (the oracle and the port's hooks are in
// decide-harness.process.test.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import {
  BOUND,
  cap,
  DEFAULTS,
  DEFERS,
  differential,
  IDENTITY,
  LAND,
  plain,
  round,
  SLOT,
} from "./decide-harness.process.test.ts";
import type { CapState } from "./decide-harness.process.test.ts";
import { truthy } from "./entry.ts";
import type { Row } from "./entry.ts";
import { A, B, C, sample } from "./turn-harness.process.test.ts";

/** A final review whose verdict closes: the report prints the redesign rounds it reads. */
const REDESIGN = { ...LAND, cap_decision: "close-and-redesign", result: "findings" };

const pick = <T>(...values: T[]) => fc.constantFrom(...values);
/** Mostly the first choice, sometimes one of the others. */
const mostly = <T>(first: T, ...others: T[]): fc.Arbitrary<T> =>
  fc.oneof({ weight: 6, arbitrary: fc.constant(first) }, { weight: 4, arbitrary: pick(...others) });
const seldom = (...choices: (readonly string[])[]): fc.Arbitrary<readonly string[]> =>
  fc.oneof(
    { weight: 12, arbitrary: fc.constant([]) },
    { weight: 2, arbitrary: fc.constantFrom(...choices) },
  );

const sometimes = (...choices: (readonly string[])[]): fc.Arbitrary<readonly string[]> =>
  fc.oneof(
    { weight: 3, arbitrary: fc.constant([]) },
    { weight: 2, arbitrary: fc.constantFrom(...choices) },
  );
const cycleArb = fc.oneof(
  {
    weight: 8,
    arbitrary: fc
      .record({
        slot: pick<Row>(SLOT, { ...SLOT, selection: "sel-1" }, BOUND, {
          ...BOUND,
          worker_run: "w 1",
          selection: "sel-2",
          ts: "2026-12-22T09:00:00+00:00",
        }),
        final: mostly<Row>({}, { ...LAND, run_id: "w1" }, { ...LAND, run_id: "w1", head: C }),
        changed: fc.boolean(),
      })
      .map(({ slot, final, changed }) => ({
        slot,
        final,
        changed: changed && !truthy(final),
        spend: round("r3"),
      })),
  },
  { weight: 1, arbitrary: fc.constant("restore the original review-cap cycle and pinned range") },
);

const argvArb = fc
  .record({
    harness: seldom(["--harness", "codex"]),
    ref: mostly(["--ref", "v1"], ["--ref", "PR-7"]),
    step: fc.oneof(
      { weight: 16, arbitrary: fc.constant(["--cap"]) },
      { weight: 5, arbitrary: fc.constant(["--cap", "--close-and-redesign"]) },
      { weight: 1, arbitrary: fc.constant(["--close-and-redesign"]) },
    ),
    base: sometimes(["--base", A], ["--base", C]),
    head: sometimes(["--head", B], ["--head", C]),
    receipt: seldom(
      ["--run-id", "r1"],
      ["--text-only"],
      ["--brief"],
      ["--self"],
      ["--result", "clean"],
      ["--rebase-from", A],
      ["--merge-from", A],
      ["--forge-state", "s.json"],
      ["--resolves", "r0"],
      ["--evidence", "ci"],
      ["--dirty"],
      ["--adjudicate"],
      ["--reviewer", "p:m@high"],
      ["--implementer", "claude-opus-5-5"],
      ["--report", "https://github.com/o/r/pull/7#r"],
      ["--finding-class", "security=1"],
      ["--from-report", "r.md"],
    ),
    preserve: seldom(["--assets", "a.yaml"], ["--ledger", "l.jsonl"], ["--catalog", "c.yaml"]),
  })
  .map(({ harness, ...rest }) => [...harness, "review-round", ...Object.values(rest).flat()]);

const roundsArb = fc.array(
  fc.record({
    id: pick("r1", "r2", "r3", "r4"),
    extra: pick<Row>(
      {},
      { charge_v1: 0, patch_id: "p1" },
      { patch_id: "p2" },
      { ref: "PR-7" },
      { report: "https://x/r", evidence: ["ci", "lint"] },
      { cap_decision: "land" },
    ),
  }),
  { maxLength: 5 },
);
const stateArb: fc.Arbitrary<CapState> = fc.record({
  rounds: fc.oneof(
    {
      weight: 8,
      arbitrary: roundsArb.map((rows) => rows.map(({ id, extra }) => round(id, extra))),
    },
    { weight: 1, arbitrary: fc.constant([round("r1", { _transferred: "v2" }), round("r2")]) },
  ),
  decision: fc.oneof(
    { weight: 10, arbitrary: fc.constant({}) },
    {
      weight: 10,
      arbitrary: pick(
        cap("final-review"),
        cap("final-review", { worker_run: "w1" }),
        cap("final-review", { cap_v1: true }),
        cap("final-review", { ref_identity: IDENTITY }),
        cap("final-review", { ref: "PR-9" }),
        { ...cap("final-review"), ref: undefined },
        cap("close-and-redesign"),
        cap("ask"),
        cap("ask", { cap_v1: true }),
      ),
    },
    {
      weight: 1,
      arbitrary: pick(
        cap("final-review", { ref: "https://github.com/o/r/pull/7" }),
        cap("final-review", { base: undefined }),
      ),
    },
  ),
  final: mostly<Row>(
    {},
    LAND,
    { ...LAND, result: "findings", finding_classes: { "follow-up": 1 }, red_ci: true },
    { ...LAND, head: C },
    REDESIGN,
  ),
  options: fc
    .record({
      max_rounds: mostly(3, 1, 2, 0),
      on_cap: mostly("final-review", "ask", "close-and-redesign"),
      post_cap_fix_review: fc.oneof(
        { weight: 2, arbitrary: fc.constant("never") },
        { weight: 1, arbitrary: fc.constant("once") },
      ),
      round_counting: pick("patch", "review"),
    })
    .map((chosen) => ({ ...DEFAULTS, ...chosen })),
  policy: fc.oneof(
    { weight: 6, arbitrary: fc.constant(null) },
    { weight: 2, arbitrary: fc.constant("repair Review-options.post_cap_fix_review") },
    {
      weight: 2,
      arbitrary: pick<Row>({ post_cap_fix_review: "once" }, { post_cap_fix_review: "never" }),
    },
  ),
  hold: mostly<string | null>(null, "hold the patch until its review"),
  pin: mostly<readonly [string, string] | string>(
    [A, B],
    [C, B],
    [A, C],
    "run the cap with the current PR range",
  ),
  redesign: mostly<readonly Row[] | string>(
    [round("r1", { report: "https://x/r1" }), round("r2", { evidence: ["ci"] })],
    [],
    "repair malformed review ledger row in l line 2",
  ),
  cycle: cycleArb,
  project: pick("dispatch", "recover", "continue", "redesign", "review", "cap"),
  implementer: mostly<string | { readonly error: string }>("claude-opus-5-5", {
    error: "restore the implementer's run",
  }),
});

const UNCHANGED = { slot: SLOT, final: {}, changed: false, spend: round("r3") };
const VERDICT = { ...LAND, run_id: "w1" };
const BASE: CapState = {
  rounds: [round("r1"), round("r2"), round("r3")],
  decision: {},
  final: {},
  options: DEFAULTS,
  policy: null,
  hold: null,
  pin: [A, B],
  redesign: [round("r1")],
  cycle: UNCHANGED,
  project: "review",
  implementer: "claude-opus-5-5",
};
const ONCE = { ...DEFAULTS, post_cap_fix_review: "once" };
const RANGED = ["review-round", "--ref", "v1", "--cap", "--base", A, "--head", B];
const changed = {
  slot: { ...SLOT, selection: "sel-1" },
  final: {},
  changed: true,
  spend: round("r3"),
};
// The plan's cases (C0-C7), each once.
const EDGES: readonly (readonly [readonly string[], CapState])[] = [
  [["review-round", "--ref", "v1", "--cap", "--run-id", "r1"], BASE],
  [["review-round", "--ref", "v1", "--close-and-redesign", "--brief"], BASE],
  [["review-round", "--ref", "v1", "--cap"], { ...BASE, rounds: [round("r1")] }],
  [
    ["review-round", "--ref", "v1", "--cap"],
    { ...BASE, decision: cap("final-review", { cap_v1: true }) },
  ],
  [
    ["review-round", "--ref", "v1", "--cap", "--head", C],
    { ...BASE, decision: cap("final-review", { worker_run: "f1" }), final: LAND },
  ],
  [
    ["review-round", "--ref", "v1", "--cap", "--head", C],
    {
      ...BASE,
      decision: cap("final-review"),
      final: LAND,
      hold: "hold the patch until its review",
    },
  ],
  [
    ["review-round", "--ref", "v1", "--cap", "--close-and-redesign"],
    { ...BASE, decision: cap("final-review", { ref_identity: IDENTITY }) },
  ],
  [["review-round", "--ref", "v1", "--cap", "--close-and-redesign"], BASE],
  [
    ["review-round", "--ref", "v1", "--cap", "--close-and-redesign"],
    { ...BASE, options: { ...DEFAULTS, on_cap: "ask" } },
  ],
  [["review-round", "--ref", "v1", "--cap"], { ...BASE, pin: [C, B] }],
  [
    ["review-round", "--ref", "v1", "--cap"],
    { ...BASE, pin: "run the cap with the current PR range" },
  ],
  [
    ["review-round", "--ref", "v1", "--cap", "--base", C],
    { ...BASE, decision: cap("final-review"), pin: [C, B] },
  ],
  [
    ["review-round", "--ref", "v1", "--cap", "--base", A],
    { ...BASE, decision: cap("final-review") },
  ],
  [
    ["review-round", "--ref", "v1", "--cap"],
    { ...BASE, decision: cap("close-and-redesign"), redesign: "bad row" },
  ],
  [
    ["review-round", "--ref", "v1", "--cap"],
    { ...BASE, final: LAND, decision: cap("final-review", { worker_run: "f1" }) },
  ],
  // A final review that closes reads the redesign rounds, which print, or raise after the first line;
  // one that lands reads none, even where reading them would raise.
  [
    ["review-round", "--ref", "v1", "--cap"],
    { ...BASE, final: REDESIGN, decision: cap("final-review", { worker_run: "f1" }) },
  ],
  [
    ["review-round", "--ref", "v1", "--cap"],
    {
      ...BASE,
      final: REDESIGN,
      decision: cap("final-review", { worker_run: "f1" }),
      redesign: "repair malformed review ledger row in l line 2",
    },
  ],
  [
    ["review-round", "--ref", "v1", "--cap"],
    {
      ...BASE,
      final: LAND,
      decision: cap("final-review", { worker_run: "f1" }),
      redesign: "repair malformed review ledger row in l line 2",
    },
  ],
  [["review-round", "--ref", "v1", "--cap"], { ...BASE, options: { ...DEFAULTS, max_rounds: 0 } }],
  [["review-round", "--ref", "v1", "--cap"], { ...BASE, policy: "repair the correction policy" }],
  [["review-round", "--ref", "v1", "--cap"], { ...BASE, options: ONCE }],
  // C2a: each pending step, a changed slot, a final verdict, and what raises or defers.
  [RANGED, { ...BASE, options: ONCE, cycle: changed, project: "dispatch" }],
  [RANGED, { ...BASE, options: ONCE, project: "recover" }],
  [RANGED, { ...BASE, options: ONCE, project: "continue" }],
  [RANGED, { ...BASE, options: ONCE, cycle: { ...UNCHANGED, slot: BOUND } }],
  [RANGED, { ...BASE, options: ONCE, cycle: { ...UNCHANGED, slot: BOUND, final: VERDICT } }],
  [RANGED, { ...BASE, options: ONCE, cycle: { ...changed, slot: BOUND, final: VERDICT } }],
  [
    RANGED,
    {
      ...BASE,
      options: ONCE,
      cycle: { ...changed, slot: BOUND },
      implementer: { error: "restore it" },
    },
  ],
  [RANGED, { ...BASE, options: ONCE, cycle: "restore the original review-cap cycle" }],
  // The cycle replays the recorded ref, not --ref, with the options the target's policy verified.
  [
    ["review-round", "--ref", "PR-7", "--cap", "--base", A, "--head", B],
    { ...BASE, options: ONCE, project: "recover" },
  ],
  [RANGED, { ...BASE, policy: { post_cap_fix_review: "once" }, project: "continue" }],
  // A slot with neither a selection nor a worker: Python prints `--run-id None`; the port defers.
  [RANGED, { ...BASE, options: ONCE }],
];

void test("review-round --cap and --close-and-redesign match Python's decide and inspection", () => {
  const cases = [...EDGES, ...sample(fc.tuple(argvArb, stateArb), 900, 617_44)].map(
    ([argv, state]) => [argv, plain(state)] as const,
  );
  const { kept, defers, seen } = differential(cases);
  const deferred = [...defers.values()].reduce((sum, count) => sum + count, 0);
  assert.ok(deferred < kept * 0.05, `${deferred} of ${kept} deferred`);
  for (const reason of DEFERS) assert.ok(defers.has(reason), reason);
  // The oracle reached every case: the cap commands, each refusal, each report and both raises.
  for (const start of [
    "action: run orch.py review-round --cap --ref",
    "action: review cap has not been reached (",
    "action: restore post_cap_fix_review to on",
    "action: hold the patch until its review",
    "action: review " + A.slice(0, 32),
    "action: run the cap with the current PR r",
    "review cap: v1: close-and-redesign",
    "redesign evidence for v1:",
    "review cap: v1: ask",
    "review cap: v1: land",
    "review cap: v1: final-review",
    "review range: " + A.slice(0, 26),
    "raised ValueError",
    "raised KeyError",
    "action: run orch.py dispatch-check --final-review --ref",
    "action: select " + A.slice(0, 32),
    "action: rerun land-check for the recorded final verdict",
    "action: worker w1; run orch.py review-round",
    "action: restore it",
  ])
    assert.ok(seen.has(start.slice(0, 40)), start);
});
