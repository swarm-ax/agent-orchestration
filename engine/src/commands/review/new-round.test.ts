// Literal cases for the rules that annotate and judge a new round (cases.md B4d detail: AR, CD,
// COV, RP, F).
import assert from "node:assert/strict";
import { test } from "node:test";

import { PyFloat } from "../landing/forge/py-json.ts";
import {
  annotateRound,
  checkDivergence,
  checkFinalReview,
  hasFullCoverage,
  identifiedReviewRun,
  recordPatch,
} from "./entry.ts";
import type { PatchHooks, Row } from "./entry.ts";
import { Defer } from "./report-text.ts";

const sha = (char: string) => char.repeat(40);
const [A, B, C, D] = [sha("a"), sha("b"), sha("c"), sha("d")];
const hygiene = { "Review-options": { hygiene_paths: ["docs/**"] } };

function annotate(row: unknown, earlier: unknown[] = [], policy: unknown = {}, ordinary = true) {
  const calls: unknown[][] = [];
  const fields = annotateRound(row, earlier, policy, ordinary, (base, head) => {
    calls.push([base, head]);
    return true;
  });
  return { fields, calls };
}

void test("a new round takes the lineage depth of its earlier rounds (AR1-AR3)", () => {
  assert.deepEqual(annotate("x", [], hygiene), { fields: {}, calls: [] });
  assert.deepEqual(
    annotate({ cap_decision: "land", dirty: false, base: A, head: B }, [], hygiene),
    {
      fields: {},
      calls: [],
    },
  );
  const earlier = [
    { lineage_depth: 2, patch_id: "p1" },
    { lineage_depth: 5, cap_decision: "land" },
    { lineage_depth: 7, event: "complete" },
    { lineage_depth: 8, event: null },
    { lineage_depth: true },
    "not a row",
  ];
  const depth = (row: Row, rows: unknown[] = earlier, ordinary = true) =>
    annotate(row, rows, {}, ordinary).fields;
  assert.deepEqual(depth({ resolves: ["r1"] }), { lineage_depth: 3 });
  assert.deepEqual(depth({ resolves: ["r1"], patch_id: "p1" }), { lineage_depth: 2 });
  assert.deepEqual(depth({ resolves: ["r1"], scope: "merge-resolution" }), {});
  assert.deepEqual(depth({ resolves: ["r1"], scope: "merge-resolution" }, []), {});
  assert.deepEqual(depth({ delta_from: C }, []), { lineage_depth: 1 });
  assert.deepEqual(depth({ scope: "range-diff" }), { lineage_depth: 2 });
  assert.deepEqual(depth({}, []), {});
  assert.deepEqual(depth({ resolves: [] }, []), {});
  assert.deepEqual(depth({ lineage_depth: 4, resolves: ["r1"] }), {});
  assert.deepEqual(depth({ lineage_depth: 0, resolves: ["r1"] }), { lineage_depth: 3 });
  assert.deepEqual(depth({ lineage_depth: true, resolves: ["r1"] }), { lineage_depth: 3 });
  assert.deepEqual(depth({ resolves: ["r1"] }, earlier, false), {});
  assert.deepEqual(depth({ resolves: ["r1"] }, [{ patch_id: 1 }, { lineage_depth: 0 }]), {
    lineage_depth: 1,
  });
  assert.deepEqual(depth({ resolves: ["r1"], patch_id: true }, [{ patch_id: 1 }]), {});
  assert.throws(() => depth({}, [{ patch_id: [1] }]), Defer);
  assert.throws(() => depth({ patch_id: { a: 1 } }, []), Defer);
  assert.deepEqual(depth({ patch_id: [] }, [{ patch_id: {} }]), {});
});

void test("a clean-tree delta of hygiene paths charges no round (AR4)", () => {
  const row = { dirty: false, base: A, head: B };
  const hygieneDelta = { fields: { hygiene_delta: true, charge_v1: 0 }, calls: [[A, B]] };
  assert.deepEqual(annotate(row, [], hygiene), hygieneDelta);
  assert.deepEqual(annotate({ ...row, delta_from: C }, [], hygiene), {
    fields: { lineage_depth: 1, hygiene_delta: true, charge_v1: 0 },
    calls: [[C, B]],
  });
  for (const [changed, policy, ordinary] of [
    [{ dirty: true }, hygiene, true],
    [{ dirty: 0 }, hygiene, true],
    [{ head: "" }, hygiene, true],
    [{ base: null }, hygiene, true],
    [{}, { "Review-options": { hygiene_paths: [] } }, true],
    [{}, { "Review-options": [["hygiene_paths", 1]] }, true],
    [{}, {}, true],
    [{}, hygiene, false],
  ] as const)
    assert.deepEqual(annotate({ ...row, ...changed }, [], policy, ordinary), {
      fields: {},
      calls: [],
    });
  const declined = annotateRound(row, [], hygiene, true, () => false);
  assert.deepEqual(declined, {});
  assert.throws(() => annotate(row, [], ["Review-options"]), Defer);
  assert.throws(() => annotate(row, [], "policy"), Defer);
});

const findings = (classes: unknown, row: Row = {}): Row => ({
  run_id: "r3",
  result: "findings",
  finding_classes: classes,
  ...row,
});
const redesign = { carb_decision: "redesign-required", carb_state: "redesign_required" };

void test("divergence needs blocking counts on a findings round and earlier counts (CD1-CD6)", () => {
  const earlier = [findings({ security: 1 }, { run_id: "r1" })];
  const rising = [findings({ security: 2 }, { run_id: "r1" })];
  assert.deepEqual(
    checkDivergence(findings({ security: 5 }), [...earlier, ...rising], {}),
    redesign,
  );
  assert.deepEqual(checkDivergence("x", earlier, {}), {});
  assert.deepEqual(
    checkDivergence(findings({ security: 5 }, { result: "clean" }), [...earlier, ...rising], {}),
    {},
  );
  assert.deepEqual(
    checkDivergence(findings({ security: 5 }, { cap_decision: "land" }), earlier, {}),
    {},
  );
  for (const classes of [
    { "follow-up": 2 },
    { security: true },
    { security: 0 },
    {},
    ["security"],
    null,
  ])
    assert.deepEqual(checkDivergence(findings(classes, { result: "design-gap" }), earlier, {}), {});
  const gap = findings({ security: 1, hang: -1, other: 9 }, { result: "design-gap" });
  assert.deepEqual(checkDivergence(gap, earlier, {}), redesign);
  assert.deepEqual(checkDivergence(gap, [{ result: "clean" }], {}), redesign);
  assert.deepEqual(checkDivergence(gap, [], {}), {});
  assert.deepEqual(
    checkDivergence(
      gap,
      [findings(null, { run_id: "r1" }), findings(["security"], { run_id: "r1" })],
      {},
    ),
    {},
  );
  assert.deepEqual(
    checkDivergence(gap, [findings({ "follow-up": 1 }, { run_id: "r1" })], {}),
    redesign,
  );
  assert.deepEqual(checkDivergence(gap, [{ ...earlier[0], cap_decision: "land" }], {}), {});
  assert.deepEqual(checkDivergence(gap, ["x", ...earlier], {}), redesign);
  // The same run cuts the history before it; another spelling of it does not.
  assert.deepEqual(checkDivergence(gap, [findings({ security: 1 }), ...earlier], {}), {});
  assert.deepEqual(checkDivergence({ ...gap, run_id: null }, earlier, {}), redesign);
  assert.deepEqual(
    checkDivergence(gap, [findings({ security: 1 }, { run_id: "r%33" })], {}),
    redesign,
  );
  // A patch already seen (cap rows included) is not a new round.
  const patched = { ...gap, patch_id: "p" };
  assert.deepEqual(
    checkDivergence(patched, [{ patch_id: "p", cap_decision: "land" }, ...earlier], {}),
    {},
  );
  assert.deepEqual(checkDivergence(patched, [{ patch_id: true }, ...earlier], {}), redesign);
  assert.throws(() => checkDivergence(gap, [{ patch_id: [1] }], {}), Defer);
  assert.throws(() => checkDivergence({ ...gap, patch_id: { p: 1 } }, earlier, {}), Defer);
});

void test("divergence trips after two rounds without fewer blocking findings (CD5, CD7)", () => {
  const round = (count: number, id?: string) =>
    findings({ security: count }, { run_id: "r1", ...(id === undefined ? {} : { patch_id: id }) });
  assert.deepEqual(checkDivergence(findings({ security: 3 }), [round(1), round(2)], {}), redesign);
  assert.deepEqual(checkDivergence(findings({ security: 1 }), [round(1), round(2)], {}), {});
  // CD7: an equal count does not fall, so three rounds of one blocking finding diverge (#1521 r1 F6).
  const flat = ["r1", "r2"].map((id) => findings({ security: 1 }, { run_id: id }));
  assert.deepEqual(checkDivergence(findings({ security: 1 }), flat, {}), redesign);
  assert.deepEqual(checkDivergence(findings({ security: 3 }), [round(2)], {}), {});
  assert.deepEqual(checkDivergence(findings({ "ci-fail": 2 }), [round(2), round(0)], {}), {});
  // One slot per patch: the larger count when both are positive, else the latest.
  const same = [round(1, "p"), round(2, "q"), round(1, "q")];
  assert.deepEqual(checkDivergence(findings({ security: 2 }), same, {}), redesign);
  const lower = [round(1, "p"), round(3, "q"), round(2, "q")];
  assert.deepEqual(checkDivergence(findings({ security: 2 }), lower, {}), {});
  // The patch check reads only the rounds before the same run.
  const later = [round(1), round(2), findings({ security: 1 }, { patch_id: "p" })];
  assert.deepEqual(
    checkDivergence(findings({ security: 3 }, { patch_id: "p" }), later, {}),
    redesign,
  );
  const cleaned = [round(1, "p"), round(2, "q"), { result: "clean", patch_id: "q" }];
  assert.deepEqual(checkDivergence(findings({ security: 2 }), cleaned, {}), {});
  assert.deepEqual(
    checkDivergence(findings({ security: 2 }), [round(1), round(2), round(1)], {}),
    {},
  );
  for (const max of [1, 9, true, 2.5])
    assert.deepEqual(
      checkDivergence(findings({ security: 3 }), [round(1), round(2)], { max_rounds: max }),
      redesign,
    );
  for (const max of [null, "3", [3]])
    assert.throws(
      () => checkDivergence(findings({ security: 3 }), [round(1)], { max_rounds: max }),
      Defer,
    );
  assert.deepEqual(checkDivergence(findings({ security: 3 }), [], { max_rounds: null }), {});
});

const range = (base: string, head: string, row: Row = {}): Row => ({
  base,
  head,
  dirty: false,
  ...row,
});

void test("full coverage chains full, delta and range-diff reviews in ledger order (COV1-COV6)", () => {
  const covers = (
    rows: Row[],
    base: unknown,
    head: unknown,
    verified = false,
    errors: unknown[] = [],
  ) =>
    hasFullCoverage(
      rows.map((row, at) => [at, row] as const),
      base,
      head,
      { errors, verifiedRangeDiffs: verified },
    );
  assert.equal(covers([range(A, B)], A, B), true);
  assert.equal(covers([range(A, B)], A, C), false);
  for (const row of [
    { dirty: true },
    { dirty: 0 },
    { _implementer_run: 1 },
    { role: "implementer" },
    { head: A },
    { base: "" },
  ])
    assert.equal(covers([range(A, B, row)], A, B), false);
  assert.equal(covers([range(A, B)], A, B, false, [0]), false);
  assert.equal(covers([range(A, B)], A, B, false, [false]), false);
  assert.equal(covers([range(A, B)], A, B, false, [true]), true);
  assert.equal(covers([range(A, B), range(A, C, { delta_from: B })], A, C), true);
  assert.equal(covers([range(A, C, { delta_from: B }), range(A, B)], A, C), false);
  assert.equal(covers([range(A, C, { delta_from: D })], A, C), false);
  const rebase = range(C, D, { scope: "range-diff", old_base: A, old_head: B });
  assert.equal(covers([range(A, B), rebase], C, D), true);
  assert.equal(covers([rebase], C, D, true), false);
  const moved = { ...rebase, old_head: C };
  assert.equal(covers([range(A, B), moved], C, D), false);
  assert.equal(covers([range(A, B), moved], C, D, true), true);
  assert.equal(covers([range(A, B), { ...moved, scope: "merge-resolution" }], C, D, true), true);
  assert.equal(covers([range(A, B), { ...moved, scope: "delta" }], C, D, true), false);
  assert.equal(covers([range(A, B), range(A, B, { scope: null, delta_from: A })], A, B), true);
  assert.equal(covers([range(C, D, { old_base: null })], C, D), false);
  const unset = { scope: "range-diff", old_base: A, old_head: "" };
  assert.equal(covers([range(A, ""), range(C, D, unset)], C, D), false);
  assert.equal(covers([range(A, null as unknown as string)], A, null), false);
  // Python tuples: True == 1 and 1.0 share a slot; a container crashes where it is hashed.
  assert.equal(covers([range(A, B, { base: 1 })], true, B), true);
  assert.equal(covers([range(A, B, { base: 1, head: true })], 1, 1), false);
  assert.equal(covers([range(A, B, { base: [1], head: [1] })], A, B), false);
  assert.throws(() => covers([range(A, B, { base: [1] })], A, B), Defer);
  assert.throws(() => covers([range(A, B, { scope: "range-diff", old_base: {} })], A, B), Defer);
  assert.throws(() => covers([range(A, B, { delta_from: [C] })], A, B), Defer);
  assert.throws(() => covers([], [A], B), Defer);
});

interface PatchState {
  readonly patch?: readonly [string, string];
  readonly diff?: string;
  readonly observed?: ReturnType<PatchHooks["observe"]>;
  readonly compared?: ReturnType<PatchHooks["compare"]>;
}

function patch(
  row: Row,
  earlier: Row[] = [],
  ordinary = true,
  options: Row = {},
  state: PatchState = {},
) {
  const calls: unknown[][] = [];
  const hooks: PatchHooks = {
    patchId: (base, head) => (
      calls.push(["patchId", base, head]),
      {
        ...(state.patch ? { patch: state.patch } : {}),
        ...(state.diff === undefined ? {} : { diff: state.diff }),
      }
    ),
    observe: (current, prior) => (
      calls.push(["observe", current, prior]),
      state.observed ?? { source: "manual", supplied: current.base }
    ),
    compare: (prior) => (
      calls.push(["compare", prior]),
      state.compared ?? { kind: "patch-changed" }
    ),
    retry: (current, runs) => `<retry#${calls.push(["retry", current, runs]) - 1}>`,
  };
  return { answer: recordPatch(row, earlier, ordinary, options, hooks), calls };
}

const fields = (answer: ReturnType<typeof recordPatch>) =>
  answer.kind === "patched" ? answer.fields : answer.message;

void test("a clean-tree range records its patch id and charges one round (RP1-RP4)", () => {
  const row = { run_id: "r2", ref: "main", base: A, head: B, dirty: false };
  for (const changed of [{ dirty: true }, { dirty: 0 }, { base: "" }, { head: null }])
    assert.deepEqual(patch({ ...row, ...changed }), {
      answer: { kind: "patched", fields: {} },
      calls: [],
    });
  const id = ["patch", "ab01"] as const;
  assert.deepEqual(patch(row, [], false, {}, { patch: id }), {
    answer: { kind: "patched", fields: { patch_id: "patch:ab01" } },
    calls: [["patchId", A, B]],
  });
  assert.deepEqual(fields(patch(row, [], false).answer), {});
  assert.deepEqual(fields(patch(row, [], true, {}, { patch: id }).answer), {
    patch_id: "patch:ab01",
    charge_v1: 1,
  });
  assert.deepEqual(fields(patch(row, [], true, {}, { diff: "empty" }).answer), {
    charge_v1: 1,
    version_diff: "empty",
    budget_key: `range:${A}..${B}`,
  });
  assert.deepEqual(fields(patch({ ...row, base: 1, head: true }).answer), {
    charge_v1: 1,
    version_diff: "unreadable",
    budget_key: "range:1..True",
  });
  const { ref: _ref, ...unset } = row;
  assert.throws(() => patch(unset), Defer);
  assert.deepEqual(fields(patch(unset, [], false).answer), {});
});

void test("the version observation pins the target and the preserved patch (RP5-RP9)", () => {
  const row = { run_id: "r2", ref: "main", base: A, head: B, dirty: false };
  const id = ["patch", "ab01"] as const;
  const missing = { missing: "base commit", endpoints: [A, B], recovery: "run git fetch" };
  const { answer, calls } = patch(row, [], true, {}, { patch: id, observed: missing });
  assert.deepEqual(answer, {
    kind: "invalid",
    message: `missing base commit for ${A} ${B}; run git fetch; retry <retry#2>`,
  });
  assert.deepEqual(calls.at(-1), ["retry", { ...row, patch_id: "patch:ab01", charge_v1: 1 }, []]);
  const observed = { target: ["main", D, null] as const, source: "snapshot", supplied: C };
  assert.deepEqual(fields(patch(row, [], true, {}, { observed }).answer), {
    charge_v1: 1,
    version_diff: "unreadable",
    budget_key: `range:${A}..${B}`,
    version_target: ["main", D, null],
    version_source: "snapshot",
    supplied_base: C,
  });
  const prior = { run_id: "r1", base: A, head: C, patch_id: "patch:0f" };
  const earlier = [prior, { ...prior, patch_id: "other", cap_decision: "land" }];
  const kept = patch(row, earlier, true, {}, { patch: id, compared: { kind: "same-patch" } });
  assert.deepEqual(fields(kept.answer), {
    patch_id: "patch:ab01",
    charge_v1: 0,
    preserved_from: "patch:0f",
  });
  assert.deepEqual(kept.calls.slice(1), [
    ["observe", { ...row, patch_id: "patch:ab01", charge_v1: 1 }, prior],
    ["compare", prior],
  ]);
  assert.deepEqual(fields(patch(row, earlier, true, {}, { patch: id }).answer), {
    patch_id: "patch:ab01",
    charge_v1: 1,
  });
  const keyed = { ...prior, patch_id: "", budget_key: "range:x" };
  assert.deepEqual(fields(patch(row, [keyed], true, {}, { compared: { kind: "x" } }).answer), {
    charge_v1: 0,
    version_diff: "unreadable",
    budget_key: `range:${A}..${B}`,
    preserved_from: "range:x",
  });
  for (const unkeyed of [
    { ...prior, patch_id: null },
    { ...prior, base: "" },
    { ...prior, head: null },
  ])
    assert.deepEqual(
      patch(row, [unkeyed]).calls.map(([name]) => name),
      ["patchId", "observe"],
    );
  const failed = { kind: "unknown", error: missing };
  assert.deepEqual(
    fields(patch(row, [prior], true, {}, { compared: failed }).answer),
    `missing base commit for ${A} ${B}; run git fetch; retry <retry#3>`,
  );
  assert.deepEqual(
    fields(patch(row, [prior], true, { round_counting: "review" }, { compared: failed }).answer),
    {
      charge_v1: 1,
      version_diff: "unreadable",
      budget_key: `range:${A}..${B}`,
    },
  );
});

const record: Row = { run_id: "w1", repo: "x", ref: "main", base: A, head: B, dirty: false };
const final: Row = {
  ...record,
  role: "reviewer",
  provider: "p",
  model: "m",
  effort: "high",
  result: "clean",
};
const decision: Row = { decision: "final-review", worker_run: "w1", base: A, head: B };

function finalReview(row: Row, decided: Row = decision, recorded: unknown = null) {
  const calls: unknown[][] = [];
  const answer = checkFinalReview(
    row,
    decided,
    recorded,
    (ref, repo) => `<cap#${calls.push(["capCommand", ref, repo]) - 1}>`,
    (current, runs) => `<retry#${calls.push(["retry", current, runs]) - 1}>`,
  );
  return { answer, calls };
}

void test("the final review runs on the pinned range by the pinned worker (F1-F3)", () => {
  for (const [decided, recorded] of [
    [{ ...decision, decision: "ask" }, null],
    [decision, { cap_decision: "land" }],
    [{ ...decision, worker_run: "w2" }, null],
  ] as const) {
    const { answer, calls } = finalReview(final, decided, recorded);
    assert.deepEqual(answer, { kind: "invalid", message: "run <cap#0>" });
    assert.deepEqual(calls, [["capCommand", "main", "x"]]);
  }
  assert.throws(() => finalReview(final, { worker_run: "w1" }), Defer);
  assert.throws(() => finalReview(final, { decision: "final-review", worker_run: "w1" }), Defer);
  const pinned = "record a clean-tree full review of the pinned range with <retry#0>";
  for (const row of [
    { ...final, head: C },
    { ...final, dirty: 0 },
    { ...final, delta_from: C },
    { ...final, scope: "range-diff" },
  ]) {
    const { answer, calls } = finalReview(row);
    assert.deepEqual(answer, { kind: "invalid", message: pinned });
    assert.deepEqual(calls, [["retry", { ...row, base: A, head: B, delta_from: null }, []]]);
  }
  const identity = "record the pinned reviewer identity and evidence with <retry#0>";
  for (const row of [
    { ...final, role: "implementer" },
    { ...final, effort: "huge" },
    { ...final, provider: "p q" },
    { ...final, model: 1 },
  ])
    assert.deepEqual(finalReview(row).answer, { kind: "invalid", message: identity });
  assert.equal(identifiedReviewRun({ ...final, effort: "x@HIGH" }), true);
  assert.equal(identifiedReviewRun({ ...final, provider: " p", effort: " high " }), true);
  assert.equal(identifiedReviewRun({ ...final, model: "a;b" }), false);
  assert.equal(identifiedReviewRun({ ...final, run_id: "bad id" }), false);
  assert.throws(() => identifiedReviewRun({ ...final, model: "\u00e9" }), Defer);
});

void test("the final review lands or closes by its blocking classes (F4-F6)", () => {
  const decided = (row: Row) => finalReview({ ...final, ...row }).answer;
  const land = { kind: "decided", cap_decision: "land" };
  const close = { kind: "decided", cap_decision: "close-and-redesign" };
  assert.deepEqual(decided({}), land);
  assert.deepEqual(decided({ result: "findings", finding_classes: { "follow-up": 1 } }), land);
  assert.deepEqual(decided({ result: "regression" }), close);
  assert.deepEqual(decided({ result: "findings", finding_classes: { security: 1 } }), close);
  assert.deepEqual(decided({ result: "findings", finding_classes: ["hang"] }), close);
  assert.deepEqual(decided({ result: "findings", finding_classes: "xci-failx" }), close);
  assert.deepEqual(decided({ result: "findings", finding_classes: {} }), {
    kind: "invalid",
    message:
      "classify the final review findings using --finding-class and rerun with the same --run-id",
  });
  assert.throws(() => decided({ result: "findings", finding_classes: 5 }), Defer);
  assert.deepEqual(decided({ result: "regression", finding_classes: 5 }), close);
  const { result: _result, ...unset } = final;
  assert.throws(() => finalReview(unset), Defer);
});

void test("decision numbers that JS cannot read as Python does defer (#1521 r1 F1-F4)", () => {
  const M = Number.MAX_SAFE_INTEGER;
  const run = (classes: Row, id: string, row: Row = {}) =>
    findings(classes, { run_id: id, ...row });
  // F1: Python sums M + 3 exactly twice and asks for a redesign; JS rounds the last sum to M + 1.
  const climbing = [run({ security: 1 }, "r1"), run({ security: M, hang: 3 }, "r2")];
  assert.throws(
    () => checkDivergence(run({ security: M, hang: 2, "ci-fail": 1 }, "r3"), climbing, {}),
    Defer,
  );
  // F2: 2**53 and 2**53 + 1 are one JS number, so ranges and patch ids past 2**53 defer.
  const big = 2 ** 53;
  const covers = (rows: Row[], base: unknown, head: unknown) =>
    hasFullCoverage(
      rows.map((row, at) => [at, row] as const),
      base,
      head,
    );
  assert.throws(() => covers([range(A, B, { base: big })], big, B), Defer);
  assert.throws(() => covers([], A, -big), Defer);
  assert.throws(() => finalReview({ ...final, base: big }, { ...decision, base: big }), Defer);
  assert.throws(
    () => checkDivergence(run({ security: 2 }, "r3", { patch_id: big }), climbing, {}),
    Defer,
  );
  // F3: NaN is truthy in Python; Infinity and -0 defer with it.
  for (const odd of [Number.NaN, Number.POSITIVE_INFINITY, -0]) {
    assert.throws(() => covers([range(A, B), range(A, C, { delta_from: odd })], A, C), Defer);
    assert.throws(() => finalReview({ ...final, scope: odd }), Defer);
    assert.throws(() => finalReview(final, decision, odd), Defer);
    assert.throws(() => annotate({ resolves: ["r1"], delta_from: odd }, []), Defer);
  }
  // F4: a float the reader keeps apart from ints (py-json's PyFloat), or any non-integer, defers.
  for (const one of [new PyFloat(1), 1.5]) {
    const rounds = [run({ security: 1 }, "r1"), run({ security: 1, hang: one }, "r2")];
    assert.throws(() => checkDivergence(run({ security: 1 }, "r3"), rounds, {}), Defer);
    assert.throws(() => annotate({ resolves: ["r1"] }, [{ lineage_depth: one }]), Defer);
  }
  assert.throws(() => annotate({ resolves: ["r1"] }, [{ lineage_depth: new PyFloat(2) }]), Defer);
});

void test("inputs where Python raises defer to Python (#1521 r1 F5)", () => {
  const { run_id: _run, ...anonymous } = final;
  assert.throws(() => finalReview(anonymous), Defer);
  assert.throws(() => checkDivergence(findings({ security: 2 }), [{ patch_id: ["x"] }], {}), Defer);
  assert.throws(() => finalReview({ ...final, result: "findings", finding_classes: 1 }), Defer);
  assert.throws(() => annotate({}, [], null), Defer);
});

const parsed = (rows: Row[], base: unknown, head: unknown) =>
  hasFullCoverage(
    rows.map((row, at) => [at, row] as const),
    base,
    head,
  );
const ones = ["r1", "r2"].map((id) => findings({ security: 1 }, { run_id: id }));

void test("a bigint count defers (#1521 r2 F1)", () => {
  // An int in Python, but no JS number: the count would be skipped.
  assert.throws(() => checkDivergence(findings({ security: 1n }), ones, {}), Defer);
});

void test("a list with a hole fails (#1521 r2 F2)", () => {
  // JSON reads a hole as null, which Array.every skips.
  const hole: unknown[] = [];
  hole.length = 1;
  assert.throws(() => finalReview({ ...final, base: hole }, { ...decision, base: [A] }), TypeError);
  assert.throws(() => annotate({ resolves: ["r1"] }, hole), TypeError);
});

void test("a getter or a proxy fails before it is read (#1521 r2 F3)", () => {
  // Either can answer each read differently.
  let reads = 0;
  const shifting = {
    ...range(A, C),
    get delta_from() {
      reads++;
      return reads > 1 ? Number.NaN : null;
    },
  };
  assert.throws(() => parsed([shifting], A, C), TypeError);
  assert.equal(reads, 0);
  assert.throws(() => parsed([new Proxy(range(A, C), {})], A, C), TypeError);
  assert.throws(
    () => checkDivergence(findings({ security: 2 }), new Proxy(ones, {}), {}),
    TypeError,
  );
});

void test("a row without a prototype is read as any row, exact in its fields (#1521 r2 F5)", () => {
  const bare = Object.assign(Object.create(null) as Row, { extra: 1.5 });
  assert.deepEqual(checkDivergence(bare, [bare], {}), {});
  assert.deepEqual(annotate(bare, [bare]).fields, {});
  assert.equal(parsed([bare], A, B), false);
  // No JSON text reads as NaN, in a decision field or not (#1521 final review).
  const nan = Object.assign(Object.create(null) as Row, { extra: Number.NaN });
  assert.throws(() => checkDivergence(nan, [], {}), Defer);
});

void test("a NaN inside a decision list or in the coverage errors defers (#1521 r2 F7)", () => {
  assert.throws(
    () => annotateRound({ base: [{ x: Number.NaN }] }, [], {}, true, () => false),
    Defer,
  );
  assert.throws(() => hasFullCoverage([], "a", "b", { errors: [Number.NaN] }), Defer);
});
