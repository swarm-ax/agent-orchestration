// Literal cases from the B4 table rows A6, B1, B2, B5 and R1-R2: adjudicate.projected,
// numbered_rounds, _review_outcome, the run identity, the row shape and --resolves.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  checkResolutions,
  numberedRounds,
  ordinaryBudget,
  projectedCounts,
  resolutionIssue,
  resolutionSourceReady,
  resolutionTarget,
  reviewOutcome,
  reviewRowShape,
  runKey,
  sameRun,
  validFindingClasses,
} from "./entry.ts";
import type { ReviewOptions, Row } from "./entry.ts";
import { Defer } from "./report-text.ts";

const item = (id: string, kind: string, reach = "real") => ({
  finding_id: id,
  original_class: kind,
  original_reach: reach,
});
const order = (value: unknown) => JSON.stringify(value);
const project = (row: Row, options: { block_other_in_delta?: unknown } = {}) =>
  order(projectedCounts(row, options));
const options: ReviewOptions = {
  max_rounds: 3,
  stop_on_regression: true,
  block_followups_before_cap: false,
  after_cap_blocking: ["regression-vs-base", "security", "data-loss"],
  round_counting: "patch",
};
const sha = (char: string) => char.repeat(40);

void test("A6.1-A6.2 counts without items or ratchet stay as recorded", () => {
  for (const counts of [undefined, null, {}, [], "x"])
    assert.equal(
      project({ finding_classes: counts, items: [item("F1", "other", "contrived")] }),
      order(counts),
    );
  assert.equal(project({ finding_classes: { other: 1 } }), order({ other: 1 }));
  assert.equal(
    project({ finding_classes: { other: 1 }, scope: "merge-resolution", lineage_depth: 3 }),
    order({ other: 1 }),
  );
});

void test("A6.3-A6.4 adjudications and contrived other move one count each", () => {
  const row = {
    finding_classes: { security: 2, other: 2 },
    items: [
      item("F1", "security"),
      item("F2", "security"),
      item("F3", "other", "contrived"),
      item("F4", "other"),
    ],
    _adjudications: [{ finding_id: "F2", adjudicated_class: "accepted-risk" }],
  };
  assert.equal(project(row), order({ security: 1, other: 1, "accepted-risk": 2 }));
  const all = {
    ...row,
    _adjudications: [{ finding_id: "F1", adjudicated_class: "follow-up" }, ...row._adjudications],
  };
  assert.equal(project(all), order({ other: 1, "follow-up": 1, "accepted-risk": 2 }));
  const empty = { ...row, _adjudications: [{ finding_id: "F3", adjudicated_class: "" }] };
  assert.equal(project(empty), order({ security: 2, other: 1, "accepted-risk": 1 }));
  const kept = { ...row, _adjudications: [{ finding_id: "F3", adjudicated_class: "follow-up" }] };
  assert.equal(project(kept), order({ security: 2, other: 1, "follow-up": 1 }));
  const later = [
    { finding_id: "F1", adjudicated_class: "follow-up" },
    { finding_id: "F1", adjudicated_class: "accepted-risk" },
  ];
  assert.equal(
    project({ ...row, _adjudications: later }),
    order({ security: 1, other: 1, "accepted-risk": 2 }),
  );
});

void test("A6.5 ratchet rows turn remaining other into follow-up unless blocked", () => {
  const counts = { "follow-up": 1, other: 2, hang: 1 };
  for (const ratchet of [{ scope: "delta" }, { delta_from: sha("a") }, { lineage_depth: 1 }])
    assert.equal(
      project({ finding_classes: counts, ...ratchet }),
      order({ "follow-up": 3, hang: 1 }),
    );
  assert.equal(
    project({ finding_classes: { other: 1 }, delta_from: "x" }),
    order({ "follow-up": 1 }),
  );
  assert.equal(
    project({ finding_classes: counts, delta_from: "x" }, { block_other_in_delta: true }),
    order(counts),
  );
  assert.equal(
    project({ finding_classes: counts, delta_from: "x" }, { block_other_in_delta: 1 }),
    order({ "follow-up": 3, hang: 1 }),
  );
  for (const depth of [0, true, 1.5, "2", 2 ** 60])
    assert.equal(
      project({ finding_classes: counts, lineage_depth: depth }),
      order(depth === 2 ** 60 ? { "follow-up": 3, hang: 1 } : counts),
      String(depth),
    );
  assert.equal(project({ finding_classes: counts, delta_from: "" }), order(counts));
});

void test("an item whose class is missing from the counts raises like the Python KeyError", () => {
  const row = { finding_classes: { hang: 1 }, items: [item("F1", "other", "contrived")] };
  assert.throws(() => projectedCounts(row, {}), TypeError);
  assert.equal(project({ ...row, items: [item("F1", "security")] }), order({ hang: 1 }));
});

void test("B1.1-B1.9 round numbering by patch, hygiene and cap rows", () => {
  const count = (rows: Row[], counting = "patch") =>
    numberedRounds(rows, { round_counting: counting });
  assert.deepEqual(count([]), []);
  const p1 = { patch_id: "p1" };
  const p2 = { patch_id: "p2" };
  assert.deepEqual(count([p1, { ...p2, cap_decision: "land" }, p1]), [1, 1, 1]);
  assert.deepEqual(count([p1, { ...p2, cap_decision: "" }, p1]), [1, 2, 3]);
  for (const charge of [0, false])
    assert.deepEqual(count([p1, { ...p2, hygiene_delta: true, charge_v1: charge }, p1]), [1, 1, 1]);
  assert.deepEqual(count([p1, { ...p2, hygiene_delta: 1, charge_v1: 0 }, p1]), [1, 2, 3]);
  assert.deepEqual(count([p1, p1, p1], "review"), [1, 2, 3]);
  for (const charge of [1, true])
    assert.deepEqual(count([p1, { ...p1, charge_v1: charge }]), [1, 2]);
  assert.deepEqual(count([p1, p1, p2, p2, p1]), [1, 1, 2, 2, 3]);
  assert.deepEqual(count([p1, { ...p2, preserved_from: "p1" }, p1]), [1, 1, 2]);
  assert.deepEqual(count([{}, {}, { patch_id: 7 }, { patch_id: "" }]), [1, 2, 3, 4]);
  const keyed = [{ patch_id: "", budget_key: "k" }, { budget_key: "k" }, { patch_id: "k" }];
  assert.deepEqual(count(keyed), [1, 1, 1]);
});

void test("B1.7 the ordinary budget caps at max_rounds and rejects a limit below one", () => {
  const rows = [{ patch_id: "a" }, { patch_id: "b" }];
  assert.deepEqual(ordinaryBudget(rows, options), { count: 2, remaining: 1, capped: false });
  assert.deepEqual(ordinaryBudget([...rows, { patch_id: "c" }, { patch_id: "d" }], options), {
    count: 4,
    remaining: 0,
    capped: true,
  });
  assert.deepEqual(ordinaryBudget([], options), { count: 0, remaining: 3, capped: false });
  assert.throws(() => ordinaryBudget(rows, { ...options, max_rounds: 0 }), {
    name: "Error",
    message: "repair Review-options.max_rounds and retry",
  });
});

void test("B2.1-B2.10 review outcomes follow the first matching rule", () => {
  const outcome = (record: Row, rounds = 1, extra: Partial<ReviewOptions> = {}) =>
    reviewOutcome(record, rounds, { ...options, ...extra });
  const hang = { result: "findings", finding_classes: { hang: 1 } };
  const followUp = { result: "findings", finding_classes: { "follow-up": 1 } };
  assert.equal(outcome({ result: "clean", cap_decision: "close-and-redesign" }), "redesign");
  assert.equal(outcome({ result: "clean", carb_decision: "redesign-required" }), "redesign");
  assert.equal(outcome({ ...hang, cap_decision: "land" }), "redesign");
  assert.equal(outcome({ ...followUp, cap_decision: "land" }), "clean");
  assert.equal(outcome({ result: "design-gap" }), "redesign");
  assert.equal(outcome({ result: "regression" }), "redesign");
  assert.equal(outcome({ result: "regression" }, 1, { stop_on_regression: false }), "continue");
  assert.equal(outcome(hang, 2), "continue");
  assert.equal(outcome(hang, 3), "redesign");
  assert.equal(outcome({ ...hang, _cap_round: 3 }, 1), "redesign");
  assert.equal(outcome({ ...hang, _cap_round: 1 }, 5), "continue");
  const cleanFollowUp = { result: "clean", finding_classes: { "follow-up": 1 } };
  assert.equal(outcome(cleanFollowUp), "nonblocking");
  assert.equal(outcome(cleanFollowUp, 1, { block_followups_before_cap: true }), "continue");
  assert.equal(outcome(cleanFollowUp, 3, { block_followups_before_cap: true }), "nonblocking");
  assert.equal(outcome({ result: "clean" }), "clean");
  assert.equal(outcome({ result: "clean", finding_classes: [] }), "clean");
  assert.equal(outcome({ result: "clean", finding_classes: "x" }), "nonblocking");
  for (const counts of [null, {}])
    assert.equal(outcome({ result: "findings", finding_classes: counts }, 3), "classify");
  assert.equal(outcome({ result: "findings", finding_classes: null }, 2), "continue");
  assert.equal(outcome(followUp), "nonblocking");
  assert.equal(outcome(followUp, 1, { block_followups_before_cap: true }), "continue");
  assert.equal(outcome({ result: "findings", finding_classes: { other: 1 } }), "continue");
  assert.equal(outcome({ result: "findings", finding_classes: { other: 1 } }, 3), "nonblocking");
  const deltaOther = { result: "findings", finding_classes: { other: 1 }, delta_from: sha("a") };
  const deltaOpts = { max_rounds: 3, after_cap_blocking: [] as string[] };
  assert.equal(outcome(deltaOther, 2, deltaOpts), "nonblocking");
  assert.equal(outcome(deltaOther, 2, { ...deltaOpts, block_other_in_delta: true }), "continue");
  assert.equal(outcome(deltaOther, 3, { ...deltaOpts, block_other_in_delta: true }), "nonblocking");
  const other = { result: "findings", finding_classes: { other: 1 } };
  assert.equal(outcome(other, 3, { after_cap_blocking: ["other"] }), "redesign");
  assert.equal(outcome({ result: "clean", finding_classes: { bogus: 1 } }), "nonblocking");
  assert.equal(outcome({ result: "findings", finding_classes: { other: 0 } }, 3), "redesign");
  assert.equal(outcome({ result: "bogus", finding_classes: { "follow-up": 1 } }, 3), "redesign");
  assert.equal(outcome({ result: "findings" }, 3), "redesign");
});

void test("R2.1 valid finding classes are positive bounded integers of known classes", () => {
  assert.equal(validFindingClasses({ hang: 1, other: 2 ** 31 - 1 }), true);
  for (const counts of [{}, [], null, { hang: 0 }, { hang: true }, { hang: 2 ** 31 }, { x: 1 }])
    assert.equal(validFindingClasses(counts), false, order(counts));
  assert.equal(validFindingClasses({ hang: 1.5 }), false);
});

void test("R1.1-R1.3 run keys keep the raw spelling after up to four percent decodes", () => {
  assert.equal(runKey("run-1:a/b.c_d"), "run-1:a/b.c_d");
  assert.equal(runKey("a".repeat(200)), "a".repeat(200));
  for (const bad of ["", "a".repeat(201), "a b", "a\n", "a%20", "%g1", "%2", 5, null, "\u00e9"])
    assert.equal(runKey(bad), undefined, String(bad));
  assert.equal(runKey("a%41%2f"), "a%41%2f");
  assert.equal(runKey("%25252541"), "%25252541");
  assert.equal(runKey("%2525252541"), undefined);
  assert.equal(runKey("%2541%"), undefined);
  assert.equal(sameRun("a", "a"), true);
  assert.equal(sameRun("a%41", "aA"), false);
  assert.equal(sameRun("a b", "a b"), false);
  assert.equal(sameRun(null, null), false);
});

void test("R2.2-R2.7 review row shapes", () => {
  const full = { base: sha("a"), head: sha("b"), dirty: false };
  assert.equal(reviewRowShape(full), true);
  assert.equal(reviewRowShape({}), true);
  assert.equal(reviewRowShape({ delta_from: sha("c") }), false);
  assert.equal(reviewRowShape({ ...full, delta_from: sha("c") }), true);
  assert.equal(reviewRowShape({ ...full, base: sha("a").slice(1) }), false);
  assert.equal(reviewRowShape({ ...full, dirty: 0 }), false);
  assert.equal(reviewRowShape({ ...full, delta_from: "abc" }), false);
  assert.equal(reviewRowShape({ ...full, base: "" }), false);
  assert.equal(reviewRowShape({ ...full, unexecuted: ["a", "a"] }), false);
  assert.equal(reviewRowShape({ ...full, unexecuted: ["a"] }), true);
  assert.throws(() => reviewRowShape({ ...full, unexecuted: ["\u00e9"] }), Defer);
  assert.equal(reviewRowShape({ ...full, candidate_manifest_sha256: sha("a") }), false);
  assert.equal(reviewRowShape({ ...full, candidate_manifest_sha256: "a".repeat(64) }), true);
  for (const resolves of ["r1", ["a b"], [1]])
    assert.equal(reviewRowShape({ ...full, resolves }), false, order(resolves));
  const range = { ...full, scope: "range-diff", old_base: sha("c"), old_head: sha("d") };
  assert.equal(reviewRowShape(range), true);
  assert.equal(
    reviewRowShape({ ...range, scope: "merge-resolution", delta_from: sha("e") }),
    false,
  );
  assert.equal(reviewRowShape({ ...range, delta_from: sha("e") }), true);
  assert.equal(reviewRowShape({ ...range, old_base: sha("a") }), false);
  assert.equal(reviewRowShape({ ...range, old_base: sha("d") }), false);
  assert.equal(reviewRowShape({ ...range, old_head: sha("b") }), false);
  assert.equal(reviewRowShape({ ...range, scope: "delta" }), false);
  assert.equal(reviewRowShape({ ...full, old_head: sha("d") }), false);
  assert.equal(
    reviewRowShape({ scope: "range-diff", old_base: sha("c"), old_head: sha("d") }),
    false,
  );
});

const target = { run_id: "t1", base: sha("a"), head: sha("b"), dirty: false };
const source = { run_id: "s1", base: sha("a"), head: sha("c"), dirty: false, result: "clean" };

void test("B5.13 resolution targets are committed findings or unexecuted reviews", () => {
  assert.equal(resolutionTarget({ ...target, result: "findings" }), true);
  assert.equal(resolutionTarget({ ...target, result: "clean" }), false);
  assert.equal(resolutionTarget({ ...target, result: "clean", unexecuted: ["x"] }), true);
  assert.equal(resolutionTarget({ ...target, result: "design-gap", dirty: null }), false);
  assert.equal(resolutionTarget({ ...target, result: "regression", run_id: "a b" }), false);
  assert.equal(resolutionTarget({ ...target, result: "findings", base: null }), false);
});

void test("B5.5-B5.8, B5.10 resolution issues", () => {
  const issue = (from: Row, to: Row, rounds = 1) => resolutionIssue(from, to, rounds, options);
  const findings = { ...source, result: "findings", finding_classes: { "follow-up": 1 } };
  const security = { ...target, result: "findings", finding_classes: { security: 1 } };
  assert.equal(issue(source, { ...target, result: "regression" }), undefined);
  assert.equal(issue(findings, { ...target, result: "clean", unexecuted: ["x"] }), undefined);
  assert.equal(
    issue(findings, { ...target, result: "regression" }),
    "result regression requires a clean independent review",
  );
  assert.equal(
    issue(findings, { ...security, cap_decision: "close-and-redesign" }),
    "outcome redesign requires a clean independent review",
  );
  assert.equal(
    resolutionIssue(
      { result: "findings", finding_classes: { "follow-up": 1 } },
      { result: "findings", finding_classes: { security: 1 } },
      1,
      { max_rounds: 1, stop_on_regression: true, after_cap_blocking: ["security"] },
    ),
    "outcome redesign requires a clean independent review",
  );
  assert.equal(
    issue(findings, { ...target, result: "findings", finding_classes: { bogus: 1 } }),
    "unclassified findings require a clean independent review",
  );
  assert.equal(issue(findings, security), undefined);
  for (const counts of [{ other: 1 }, {}, { "follow-up": 1, hang: 1 }])
    assert.equal(
      issue({ ...findings, finding_classes: counts }, security),
      "blocking findings require a clean verdict or findings with only follow-up or accepted-risk",
    );
  const contrived = {
    ...findings,
    finding_classes: { other: 1 },
    items: [item("F1", "other", "contrived")],
  };
  assert.equal(issue(contrived, security), undefined);
  assert.equal(
    issue({ ...findings, result: "regression" }, security),
    "blocking findings require a clean verdict or findings with only follow-up or accepted-risk",
  );
  assert.equal(
    issue(findings, { ...target, result: "findings", finding_classes: { hang: 1 } }),
    undefined,
  );
});

void test("B5.2-B5.4, B5.9, B5.14-B5.16 --resolves checks in Python's order", () => {
  const retry = (_row: Row, runs: readonly string[]) => `<retry ${runs.join(" ")}>`;
  const prior = { ...target, result: "findings", finding_classes: { security: 1 } };
  const check = (
    row: Row,
    runs: string[],
    rows: Row[] = [prior],
    n = rows.length + 1,
    extra = {},
  ) => checkResolutions(row, n, { ...options, ...extra }, runs, rows, retry);
  assert.deepEqual(check(source, ["t1"]), { kind: "resolutions", resolutions: [[1, prior]] });
  assert.deepEqual(check({ ...source, dirty: true }, ["t1", "x"]), {
    kind: "invalid",
    message:
      "review s1 needs a clean or non-blocking result on a committed range to record --resolves " +
      "for t1, x; record this report with <retry > and follow its action",
  });
  const blocked = {
    ...source,
    result: "findings",
    finding_classes: { "follow-up": 1, "\u{1f600}": 1, "\uffff": 1, hang: 1 },
  };
  assert.deepEqual(check(blocked, ["t1"], [prior], 2, { block_followups_before_cap: true }), {
    kind: "invalid",
    message:
      "review s1 needs a clean or non-blocking result on a committed range " +
      "(block_followups_before_cap is enabled; remaining findings: hang, \uffff, \u{1f600}) to " +
      "record --resolves for t1; record this report with <retry > and follow its action",
  });
  assert.deepEqual(check(source, ["it's", "t1"]), {
    kind: "invalid",
    message:
      "--resolves 'it'\"'\"'s' requires an earlier findings run for this item; find the recorded ID " +
      "and add it to <retry it's t1>",
  });
  assert.deepEqual(check({ ...source, run_id: "t1" }, ["t1"]), {
    kind: "invalid",
    message:
      "--resolves t1 requires an earlier findings run for this item; find the recorded ID " +
      "and add it to <retry >",
  });
  assert.deepEqual(check(source, ["t1"], [prior], 1), {
    kind: "invalid",
    message:
      "t1 was recorded after review s1; request a later review and record it with <retry t1>",
  });
  const findings = { ...source, result: "findings", finding_classes: { other: 1 } };
  assert.deepEqual(check(findings, ["t1"], [prior], 2, { max_rounds: 2 }), {
    kind: "invalid",
    message:
      "--resolves t1: blocking findings require a clean verdict or findings with only follow-up " +
      "or accepted-risk; record the qualifying review with <retry t1>",
  });
  const second = { ...prior, run_id: "t2", patch_id: "p2" };
  const rows = [{ ...prior, patch_id: "p1" }, second, { ...prior, patch_id: "p3" }];
  assert.deepEqual(check({ ...source, patch_id: "p4" }, ["t2", "t1"], rows), {
    kind: "resolutions",
    resolutions: [
      [2, second],
      [3, rows[2]],
    ],
  });
});

void test("B5.2 sources with UNEXECUTED items or an implementer role are not ready", () => {
  const ready = (row: Row) => resolutionSourceReady(row, 1, options);
  assert.equal(ready(source), true);
  assert.equal(ready({ ...source, unexecuted: ["x"] }), false);
  assert.equal(ready({ ...source, role: "implementer" }), false);
  assert.equal(ready({ ...source, role: "orchestrator" }), true);
  assert.equal(ready({ ...source, base: "" }), false);
});
