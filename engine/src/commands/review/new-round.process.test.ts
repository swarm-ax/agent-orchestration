// Differential test against the Python oracle for annotate_round, check_divergence,
// _has_full_coverage and record_patch (its git and version reads stubbed). Then checks, by counted work,
// that the new-round rules stay linear.
import { test } from "node:test";

import fc from "fast-check";

import {
  annotateRound,
  checkDivergence,
  hasFullCoverage,
  isMap,
  recordPatch,
  truthy,
} from "./entry.ts";
import type { Observed, Row, Unavailable } from "./entry.ts";
import {
  A,
  B,
  C,
  D,
  ODD_KEYS,
  assertLinear,
  classes,
  compare,
  json,
  mostly,
  odd,
  own,
  recorder,
  runId,
  sample,
} from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";

const body = String.raw`
carb = mod("orch_review_carb")
deltas = mod("orch_review_deltas")
version = mod("orch_gate_version")
type(core).__getattr__.__globals__["_review_patch_id"] = lambda *args, **kwargs: patch_id(*args, **kwargs)
state = {}

def unavailable(seen):
    return version.Unavailable(seen["missing"], tuple(seen["endpoints"]), seen["recovery"])

class Observation:
    def __init__(self, core, root, subject, target=None):
        self.v = version

    def load_objects(self, row, prior):
        self.prior = prior

    def current(self, row, witness, tip):
        note("observe", None, row, self.prior)
        seen = state["observed"]
        if "missing" in seen:
            return unavailable(seen)
        target = seen["target"] and types.SimpleNamespace(ref=seen["target"][0], tip=seen["target"][1],
                                                           remote=seen["target"][2])
        return types.SimpleNamespace(target=target, source=types.SimpleNamespace(kind=seen["source"]),
                                     supplied=seen["supplied"])

    def compare(self, prior, new):
        note("compare", None, prior)
        seen = state["compared"]
        return types.SimpleNamespace(kind=seen["kind"], error=seen["error"] and unavailable(seen["error"]))

mod("orch_gate_version_io").VersionObservation = Observation

def patch_id(root, base, head, *, verified=False, evidence=None, files=None):
    note("patchId", None, base, head)
    if state["diff"] is not None:
        evidence["diff"] = state["diff"]
    found = state["patch"]
    return found and (found[0].encode("ascii"), bytes.fromhex(found[1]))

def patch(row, earlier, ordinary, options, hooks):
    del calls[:]
    state.clear()
    state.update(hooks)
    try:
        cap.record_patch(core, None, row, earlier, types.SimpleNamespace(_coordinates=None), retry,
                         ordinary=ordinary, options=options)
    except ValueError as exc:
        return ["invalid", str(exc), list(calls)]
    return ["patched", row, list(calls)]

def annotate(row, earlier, policy, ordinary, hygiene):
    del calls[:]
    carb.is_hygiene_delta = lambda core, root, base, head, policy, **kwargs: note("hygiene", hygiene, base, head)
    return [carb.annotate_round(core, None, row, earlier, {}, policy, ordinary=ordinary), list(calls)]

def divergence(row, earlier, options):
    carb.check_divergence(core, row, earlier, options)
    return row

OPS = {
    "annotate": annotate,
    "divergence": divergence,
    "coverage": lambda rows, base, head, errors, verified: deltas._has_full_coverage(
        [tuple(pair) for pair in rows], base, head, errors=tuple(errors), verified_range_diffs=verified),
    "patch": patch,
}
`;

interface PatchState {
  readonly patch: readonly [string, string] | null;
  readonly diff: string | null;
  readonly observed:
    | (Omit<Observed, "target"> & { readonly target: Observed["target"] | null })
    | Unavailable;
  readonly compared: { readonly kind: string; readonly error: Unavailable | null };
}

const LOCAL: Record<string, (...args: unknown[]) => unknown> = {
  annotate: (row, earlier, policy, ordinary, hygiene) => {
    const calls: unknown[] = [];
    const fields = annotateRound(
      row,
      earlier as unknown[],
      policy,
      ordinary === true,
      (base, head) => {
        calls.push(json(["hygiene", base, head]));
        return truthy(hygiene);
      },
    );
    return [isMap(row) ? { ...row, ...fields } : row, calls];
  },
  divergence: (row, earlier, options) =>
    isMap(row) ? { ...row, ...checkDivergence(row, earlier as unknown[], options as Row) } : row,
  coverage: (rows, base, head, errors, verified) =>
    hasFullCoverage(rows as [unknown, Row][], base, head, {
      errors: errors as unknown[],
      verifiedRangeDiffs: verified === true,
    }),
  patch: (row, earlier, ordinary, options, state) => {
    const { calls, hooks } = recorder();
    const { patch, diff, observed, compared } = state as PatchState;
    const note = (call: unknown[]) => calls.push(json(call));
    const answer = recordPatch(row as Row, earlier as Row[], ordinary === true, options as Row, {
      patchId: (base, head) => (
        note(["patchId", base, head]),
        { ...(patch ? { patch } : {}), ...(diff === null ? {} : { diff }) }
      ),
      observe: (current, prior) => {
        note(["observe", current, prior]);
        if ("missing" in observed) return observed;
        const { target, ...facts } = observed;
        return target ? { ...facts, target } : facts;
      },
      compare: (prior) => (
        note(["compare", prior]),
        { kind: compared.kind, ...(compared.error ? { error: compared.error } : {}) }
      ),
      retry: hooks.retry,
    });
    return answer.kind === "invalid"
      ? ["invalid", answer.message, calls]
      : ["patched", { ...(row as Row), ...answer.fields }, calls];
  },
};

const counts = fc.dictionary(
  fc.constantFrom(
    "security",
    "hang",
    "ci-fail",
    "data-loss",
    "regression-vs-base",
    "false-pass",
    "follow-up",
    "other",
    ...ODD_KEYS,
  ),
  fc.constantFrom<unknown>(0, 1, 1, 2, 3, -1, true, 1.5, "1", null),
  { maxKeys: 3 },
);
const blocking = fc.oneof({ weight: 8, arbitrary: counts }, { weight: 1, arbitrary: classes });
const patchArb = mostly<unknown>(undefined, "p", "q", "", null, 1, true, [1], {});
const plainRow = fc.record(
  {
    event: mostly<unknown>("review-round", "complete", null),
    run_id: runId,
    result: fc.constantFrom("findings", "findings", "clean", "design-gap", "regression"),
    finding_classes: blocking,
    cap_decision: mostly<unknown>(undefined, "land", "", null),
    patch_id: patchArb,
    lineage_depth: fc.constantFrom<unknown>(0, 1, 2, 3, 7, true, 1.5, -1, "2", null),
    resolves: fc.constantFrom<unknown>([], ["r1"], "r1", null),
    scope: fc.constantFrom<unknown>(null, "range-diff", "merge-resolution", "delta", ""),
    delta_from: fc.constantFrom<unknown>(null, "", A, C),
    base: mostly<unknown>(A, B, "", null, 1),
    head: mostly<unknown>(B, C, "", null, [B]),
    dirty: mostly<unknown>(false, true, 0, null),
  },
  { requiredKeys: [] },
);
const roundRow = fc
  .tuple(plainRow, odd)
  .map(([row, extra]) => (extra === undefined ? row : { ...row, ...own(...extra) }));
const someRows = fc.oneof(
  { weight: 12, arbitrary: fc.array(roundRow, { maxLength: 6 }) },
  { weight: 1, arbitrary: fc.array(fc.oneof(roundRow, fc.constant("x")), { maxLength: 4 }) },
);
const policy = mostly<unknown>(
  { "Review-options": { hygiene_paths: ["docs/**"] } },
  {},
  own("__proto__", { hygiene_paths: ["docs/**"] }),
  { "Review-options": own("constructor", ["docs/**"]) },
  { "Review-options": { hygiene_paths: [] } },
  { "Review-options": [] },
  { "Review-options": null, hygiene_paths: ["x"] },
  ["Review-options"],
);
const annotateArb = fc.tuple(
  mostly<unknown>(null, "x").chain((value) => (value === null ? roundRow : fc.constant(value))),
  someRows,
  policy,
  mostly(true, false),
  fc.constantFrom<unknown>(true, false, 1, 0, ""),
);
const divergenceArb = fc.tuple(
  roundRow,
  fc.array(
    fc.record(
      {
        run_id: fc.constantFrom("r1", "r2", "r3", "r%31"),
        result: fc.constantFrom("findings", "findings", "clean", "design-gap"),
        finding_classes: blocking,
        cap_decision: mostly<unknown>(undefined, "land"),
        patch_id: mostly<unknown>(undefined, "p", "q", "r", ""),
      },
      { requiredKeys: ["result"] },
    ),
    { maxLength: 7 },
  ),
  mostly<Row>({}, { max_rounds: 1 }, { max_rounds: 9 }, { max_rounds: true }, { max_rounds: null }),
);
const head = fc.constantFrom<unknown>(B, C, D, B, C, D, A);
const rowHead = fc.oneof(
  { weight: 9, arbitrary: head },
  { weight: 1, arbitrary: fc.constantFrom("", null) },
);
const reviewed = fc.record({
  base: mostly<unknown>(A, B, C, "", 1, true, [A]),
  head: rowHead,
  dirty: mostly<unknown>(false, true, 0),
  _implementer_run: mostly<unknown>(undefined, true, 0),
  role: mostly<unknown>(undefined, "implementer", "reviewer"),
});
const rangeDiff = fc.record(
  {
    scope: fc.constantFrom<unknown>("range-diff", "merge-resolution", "delta", null),
    old_base: mostly<unknown>(A, B, null, {}),
    old_head: rowHead,
  },
  { requiredKeys: [] },
);
// A full review, a delta from an earlier head, or a range-diff from an earlier range.
const coverageRow = fc.oneof(
  { weight: 4, arbitrary: reviewed },
  {
    weight: 3,
    arbitrary: fc
      .tuple(reviewed, mostly<unknown>(B, C, D, "", null, [B]))
      .map(([row, delta]) => ({ ...row, delta_from: delta })),
  },
  {
    weight: 3,
    arbitrary: fc.tuple(reviewed, rangeDiff).map(([row, range]) => ({ ...row, ...range })),
  },
);
const coverageArb = fc.tuple(
  fc.array(coverageRow, { maxLength: 7 }),
  mostly<unknown>(A, B, 1, true, [A]),
  head,
  fc.subarray([0, 1, 2, 3, false, true]),
  fc.boolean(),
);
const missing = fc.record({
  missing: fc.constantFrom("base commit", "historical target"),
  endpoints: fc.constantFrom([A], [A, B], []),
  recovery: fc.constantFrom("run git fetch --all", "restore version_target"),
});
const patchState = fc.record({
  patch: fc.constantFrom(null, ["k", "ab01"], ["patch", ""]),
  diff: fc.constantFrom(null, "empty", "nonempty"),
  observed: fc.oneof(
    {
      weight: 8,
      arbitrary: fc.record({
        target: fc.constantFrom(null, ["main", D, null], ["feat/x", D, "origin"]),
        source: fc.constantFrom("manual", "snapshot"),
        supplied: mostly<unknown>(A, C, 1, null),
      }),
    },
    { weight: 1, arbitrary: missing },
  ),
  compared: fc.record({
    kind: fc.constantFrom("patch-changed", "same-patch", "unknown"),
    error: mostly<unknown>(null, ...sample(missing, 3, 617_50)),
  }),
});
const patchArb2 = fc.tuple(
  fc.record(
    {
      run_id: runId,
      ref: mostly<unknown>("main", undefined),
      base: mostly<unknown>(A, "", 1, true, [A]),
      head: mostly<unknown>(B, null, C),
      dirty: mostly<unknown>(false, true, 0),
    },
    { requiredKeys: ["run_id", "ref", "base", "head", "dirty"] },
  ),
  fc.array(
    fc.record(
      {
        run_id: runId,
        base: mostly<unknown>(A, "", null),
        head: mostly<unknown>(C, ""),
        patch_id: mostly<unknown>("k:0f", "", null),
        budget_key: mostly<unknown>(undefined, "range:x", ""),
        cap_decision: mostly<unknown>(undefined, "land"),
      },
      { requiredKeys: ["run_id"] },
    ),
    { maxLength: 3 },
  ),
  mostly(true, false),
  mostly<Row>({}, { round_counting: "review" }, { round_counting: "round" }),
  patchState,
);
/** The literal cases of new-round.test.ts that pin Python's choices, checked against the oracle. */
function boundaries(): Op[] {
  const gap = { run_id: "r3", result: "design-gap", finding_classes: { security: 1 } };
  const round = (count: number, patch?: string) => ({
    run_id: "r1",
    result: "findings",
    finding_classes: { security: count },
    ...(patch === undefined ? {} : { patch_id: patch }),
  });
  const three = { ...gap, result: "findings", finding_classes: { security: 3 } };
  const range = (row: Row = {}) => ({ base: A, head: B, dirty: false, ...row });
  const pinned = { base: A, head: B, dirty: false, run_id: "r2", ref: "main" };
  const observed = { target: null, source: "manual", supplied: A };
  const quiet = {
    patch: null,
    diff: null,
    observed,
    compared: { kind: "patch-changed", error: null },
  };
  return [
    ["annotate", { resolves: ["r1"], patch_id: true }, [{ patch_id: 1 }], {}, true, true],
    ["annotate", { patch_id: [] }, [{ patch_id: {} }], {}, true, true],
    [
      "annotate",
      { resolves: ["r1"] },
      [{ lineage_depth: 8, event: null }, { lineage_depth: 2 }],
      {},
      true,
      true,
    ],
    [
      "annotate",
      range({ delta_from: C }),
      [],
      { "Review-options": { hygiene_paths: ["d"] } },
      true,
      1,
    ],
    ["annotate", range(), [], ["Review-options"], true, true],
    ["divergence", gap, [{ result: "findings", finding_classes: { "follow-up": 1 } }], {}],
    ["divergence", gap, [round(1, "r%33")], {}],
    ["divergence", gap, [{ patch_id: true }, round(1)], {}],
    ["divergence", three, [round(1), round(2)], { max_rounds: 1 }],
    ["divergence", three, [round(1, "p"), round(2, "q"), round(1, "q")], {}],
    ["divergence", three, [round(1, "p"), round(2, "q"), { result: "clean", patch_id: "q" }], {}],
    ["divergence", three, [round(1)], { max_rounds: "3" }],
    [
      "divergence",
      { ...three, finding_classes: { security: 2 } },
      [round(1, "p"), round(3, "q"), round(2, "q")],
      {},
    ],
    [
      "divergence",
      { ...three, patch_id: "p" },
      [round(1), round(2), { ...three, patch_id: "p" }],
      {},
    ],
    ["divergence", { ...three, result: "clean" }, [round(1), round(2)], {}],
    ["divergence", three, [round(1)], { max_rounds: null }],
    ["coverage", [[0, range()]], A, B, [true], false],
    ["coverage", [[0, range()]], A, B, [false], false],
    ["coverage", [[0, range({ base: 1, head: true })]], 1, 1, [], false],
    ["coverage", [[0, range({ base: [1], head: [1] })]], A, B, [], false],
    [
      "coverage",
      [
        [0, range()],
        [1, range({ base: C, head: D, scope: "delta", old_base: A, old_head: C })],
      ],
      C,
      D,
      [],
      true,
    ],
    ["coverage", [[0, range({ scope: "range-diff", old_base: {} })]], A, B, [], false],
    [
      "coverage",
      [
        [0, range({ head: "" })],
        [1, range({ base: C, head: D, scope: "range-diff", old_base: A, old_head: "" })],
      ],
      C,
      D,
      [],
      false,
    ],
    ["patch", { ...pinned, base: 1, head: true }, [], true, {}, quiet],
    [
      "patch",
      pinned,
      [{ run_id: "r1", base: A, head: C, patch_id: "", budget_key: "range:x" }],
      true,
      {},
      { ...quiet, compared: { kind: "x", error: null } },
    ],
    ["patch", { ...pinned, ref: undefined }, [], false, {}, quiet],
    ["patch", { ...pinned, ref: undefined }, [], true, {}, quiet],
  ];
}

void test("the new-round rules match the Python oracle", () => {
  const ops = [
    ...boundaries(),
    ...sample(annotateArb, 2500, 617_51).map((args): Op => ["annotate", ...args]),
    ...sample(divergenceArb, 2500, 617_52).map((args): Op => ["divergence", ...args]),
    ...sample(coverageArb, 2500, 617_53).map(([rows, ...rest]): Op => [
      "coverage",
      rows.map((row, at) => [at, row]),
      ...rest,
    ]),
    ...sample(patchArb2, 2500, 617_54).map((args): Op => ["patch", ...args]),
  ].map(json);
  compare(ops, LOCAL, body, [
    '"lineage_depth":3',
    '["hygiene",',
    '"hygiene_delta":true',
    '"carb_decision":"redesign-required","carb_state":"redesign_required"',
    '["ok",true]',
    '["ok",false]',
    '"patch_id":"k:ab01","charge_v1":1',
    '"budget_key":"range:',
    '"version_target":["feat/x"',
    '"version_source":"snapshot"',
    '"supplied_base":',
    '"preserved_from":"k:0f"',
    '"preserved_from":"range:x"',
    "; restore version_target; retry <retry#",
    '["ok",["invalid","missing base commit for ',
    '["crash","KeyError"]',
    '["crash","TypeError"]',
    '["crash","AttributeError"]',
  ]);
});

void test("the new-round rules take linear work in earlier rows", () => {
  // The inputs are plain: asPython defers a proxy, so `counted()` reads cannot reach these rules and
  // the listed primitives they and the guard call are what count (#1521 r2 F3).
  const rounds = (n: number): Row[] =>
    Array.from({ length: n }, (_, at) => ({
      run_id: `r${at}`,
      result: "findings",
      finding_classes: { security: (at % 3) + 1 },
      patch_id: `p${at % 1000}`,
      lineage_depth: at % 5,
      base: A,
      head: B,
    }));
  const chain = (n: number): [number, Row][] =>
    Array.from({ length: n }, (_, at) => [
      at,
      { base: A, head: `h${at + 1}`, dirty: false, ...(at > 0 ? { delta_from: `h${at}` } : {}) },
    ]);
  const row = {
    run_id: "new",
    result: "findings",
    finding_classes: { security: 9 },
    resolves: ["r1"],
  };
  const { hooks } = recorder();
  const observed = { source: "manual", supplied: A };
  const patchHooks = {
    patchId: () => ({}),
    observe: () => observed,
    compare: () => ({ kind: "same-patch" }),
    retry: hooks.retry,
  };
  assertLinear([
    [
      "lineage over n rounds",
      (n) => {
        const earlier = rounds(n);
        return () => annotateRound(row, earlier, {}, true, () => false);
      },
      50_000,
    ],
    [
      "divergence over n rounds",
      (n) => {
        const earlier = rounds(n);
        return () => checkDivergence(row, earlier, {});
      },
      25_000,
    ],
    [
      "a delta chain of n rows",
      (n) => {
        const rows = chain(n);
        return () => hasFullCoverage(rows, A, `h${n}`);
      },
      50_000,
    ],
    [
      "a patch over n cap rows",
      (n) => {
        const earlier = rounds(n);
        const capped = [
          earlier[0] ?? {},
          ...earlier.map((prior) => ({ ...prior, cap_decision: "land" })),
        ];
        return () =>
          recordPatch(
            { ...row, ref: "main", base: A, head: B, dirty: false },
            capped,
            true,
            {},
            patchHooks,
          );
      },
      50_000,
    ],
  ]);
});
