// Literal cases for one reviewer turn (cases.md B4c detail: T1-T5, R3, F1-F6; B4e1: CO1-CO2 and the
// candidate, merge and target hooks).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  historical,
  legacyKeys,
  movedReview,
  pyEquals,
  PythonRaises,
  rebaseReviewRange,
  reviewTurn,
  roundEvidence,
} from "./entry.ts";
import type { Peer, Row, TurnHooks, TurnInput } from "./entry.ts";
import { Defer } from "./report-text.ts";

const sha = (char: string) => char.repeat(40);
const [A, B, C, D] = [sha("a"), sha("b"), sha("c"), sha("d")];
const record: Row = {
  event: "review-round",
  run_id: "r2",
  repo: "x",
  ref: "main",
  base: A,
  head: B,
  dirty: false,
  result: "findings",
  finding_classes: null,
};
const prior: Row = { ...record, run_id: "r1", head: C, finding_classes: { security: 1 } };

function setup(overrides: Partial<TurnHooks> = {}) {
  const calls: unknown[][] = [];
  const hooks: TurnHooks = {
    retry: (row, runs) => `<retry#${calls.push(["retry", row, runs]) - 1}>`,
    checkoutHead: () => (calls.push(["checkoutHead"]), undefined),
    historyContext: () => (calls.push(["historyContext"]), {}),
    implementerRuns: () => (calls.push(["implementerRuns"]), new Set<string>()),
    fullCoverage: () => (calls.push(["fullCoverage"]), true),
    shadowMatch: (_row, admitted) => admitted,
    bindCandidate: (row, previous) => (calls.push(["bindCandidate", row, previous]), { bound: 1 }),
    mergeRequest: (row) => (calls.push(["mergeRequest", row]), [C, D]),
    sameTarget: () => (calls.push(["sameTarget"]), true),
    ...overrides,
  };
  return { calls, hooks };
}

function turn(input: Partial<TurnInput>, overrides: Partial<TurnHooks> = {}) {
  const { calls, hooks } = setup(overrides);
  const answer = reviewTurn(
    { record, rows: [], peers: [], options: {}, adjudicate: false, ...input },
    hooks,
  );
  return { answer, calls };
}

const message = (answer: ReturnType<typeof reviewTurn>) =>
  answer.kind === "invalid" ? answer.message : undefined;

void test("rebase ranges reject partial or unchanged heads and find the earlier base (T2.3-T2.6)", () => {
  const row = { head: B, base: A };
  const flag = "--rebase-from";
  const distinct = "pass a distinct full old head SHA or OLD_BASE..OLD_HEAD with --rebase-from";
  const earlier =
    "pass the earlier reviewed OLD_BASE..OLD_HEAD with --merge-from, or use --delta-from on the same base";
  for (const value of [
    "abc",
    "c".repeat(39),
    "c".repeat(41),
    "c".repeat(63),
    B.toUpperCase(),
    "..",
  ])
    assert.equal(rebaseReviewRange(value, row, [], flag), distinct, value);
  assert.equal(rebaseReviewRange(`...${C}`, row, [], flag), distinct);
  assert.equal(rebaseReviewRange(`${C}..`, row, [], flag), distinct);
  assert.deepEqual(rebaseReviewRange(`X..${C.toUpperCase()}`, row, [], flag), {
    scope: "range-diff",
    old_base: "x",
    old_head: C,
  });
  assert.equal(rebaseReviewRange(C, row, [{ head: C, base: A }], "--merge-from"), earlier);
  const two = [
    { head: C, base: D },
    { head: C, base: sha("e") },
  ];
  assert.equal(rebaseReviewRange(C, row, two, "--merge-from"), earlier);
  const one = [{ head: C, base: D }, { head: C, base: D }, { head: C }, { head: D, base: A }];
  assert.deepEqual(rebaseReviewRange(C, row, one, flag), {
    scope: "range-diff",
    old_base: D,
    old_head: C,
  });
  const long = "c".repeat(64);
  assert.deepEqual(rebaseReviewRange(long, row, [{ head: long, base: D }], flag), {
    scope: "range-diff",
    old_base: D,
    old_head: long,
  });
  // Python's set keeps the first of True and 1.
  const folded = [
    { head: C, base: true },
    { head: C, base: 1 },
  ];
  assert.deepEqual(rebaseReviewRange(C, row, folded, flag), {
    scope: "range-diff",
    old_base: true,
    old_head: C,
  });
  assert.throws(() => rebaseReviewRange(C, { base: A }, [], flag), TypeError);
  assert.equal(rebaseReviewRange("abc", {}, [], flag), distinct);
  assert.throws(() => rebaseReviewRange(C, { head: B }, [{ head: C, base: D }], flag), TypeError);
  assert.deepEqual(rebaseReviewRange(`${A}..${C}`, { head: B }, [{ head: D }], flag), {
    scope: "range-diff",
    old_base: A,
    old_head: C,
  });
  assert.throws(() => rebaseReviewRange(C, row, [{ head: C, base: [D] }], flag), TypeError);
  assert.deepEqual(rebaseReviewRange(`\u00c9..${C}`, row, [], flag), {
    scope: "range-diff",
    old_base: "\u00e9",
    old_head: C,
  });
  assert.equal(rebaseReviewRange("é", row, [], flag), distinct);
});

void test("the turn is found by run ID, and self-review stays in Python (T1)", () => {
  const { ref: _ref, ...noRef } = record;
  assert.throws(() => turn({ record: noRef }), TypeError);
  assert.throws(() => turn({ record: { ...record, repo: ["x"] } }), TypeError);
  assert.throws(() => turn({ record: { ...record, event: "self-review" } }), Defer);
  const rows = [prior, { ...record, finding_classes: null }];
  const found = turn({ rows }).answer;
  assert.equal(found.kind === "turn" && found.n, 2);
  assert.equal(found.kind === "turn" && found.previous, rows[1]);
  assert.deepEqual(found.kind === "turn" && found.earlier, [prior]);
  const spelled = turn({ rows: [{ ...record, run_id: "r%32" }] }).answer;
  assert.equal(spelled.kind === "turn" && spelled.n, 2);
  const dropped = turn({ record: { ...record, _candidate: 0 } }).answer;
  assert.equal(dropped.kind === "turn" && Object.hasOwn(dropped.record, "_candidate"), false);
  const checked = turn({}, { checkoutHead: () => D }).answer;
  assert.equal(checked.kind === "turn" && checked.record.checkout_head, D);
  const kept = turn({ rows: [{ ...record, checkout_head: C }] });
  assert.deepEqual(kept.calls, []);
});

void test("rebase and merge turns keep their scope (T2, B6.4)", () => {
  const rows = [{ ...prior, head: C, base: D }];
  const rebased = turn({ rows, rebaseFrom: C }).answer;
  assert.equal(rebased.kind, "turn");
  assert.deepEqual(
    [rebased.record.scope, rebased.record.old_base, rebased.record.old_head],
    ["range-diff", D, C],
  );
  const merged = turn({ rows, rebaseFrom: "bogus", mergeFrom: C }).answer;
  assert.equal(merged.kind === "turn" && merged.record.scope, "merge-resolution");
  assert.equal(
    message(turn({ rows, mergeFrom: "bogus" }).answer),
    "pass a distinct full old head SHA or OLD_BASE..OLD_HEAD with --merge-from",
  );
  const same = [...rows, { ...record, scope: "range-diff" }];
  assert.equal(
    message(turn({ rows: same, mergeFrom: C }).answer),
    "pass a new reviewer turn ID for the merge-resolution",
  );
  assert.equal(
    message(turn({ rows: [...rows, record], rebaseFrom: C }).answer),
    "pass a new reviewer turn ID for the range-diff",
  );
});

void test("a turn recorded on an equivalent ref with other evidence is refused (T3, B6.5)", () => {
  const peer = (ref: string, row: Row): Peer => [ref, String(row.run_id), row];
  const moved = { ...record, ref: "old", head: C, repo: "y" };
  assert.equal(
    message(turn({ peers: [peer("old", moved)] }).answer),
    "review turn r2 is already recorded for y old at head " +
      C +
      " with other evidence; classify it with --run-id r2 and --finding-class CLASS; replay it only with that record's range and result, or dispatch a fresh reviewer turn and record it with <retry#1>",
  );
  const admitted = turn({ peers: [peer("old", moved)] }, { shadowMatch: () => true }).answer;
  assert.equal(admitted.kind, "turn");
  const sameRef = turn({ peers: [peer("main", { ...moved, ref: "main" })] }).answer;
  assert.equal(sameRef.kind, "turn");
  const filled = turn({ peers: [peer("old", { ...record, head: null, base: 0 })] }).answer;
  assert.equal(filled.kind, "turn");
  const spelled: Peer = ["old", "r%32", { ...record, run_id: "r2", head: "", result: "clean" }];
  assert.equal(
    message(turn({ peers: [spelled] }).answer),
    "review turn r2 is already recorded as r%32 for x main at head (none) with other evidence; replay it only with that record's range and result, or dispatch a fresh reviewer turn and record it with <retry#1>",
  );
  const equal: Peer = ["old", "r%32", { ...record, run_id: "r2" }];
  assert.equal(turn({ peers: [equal] }).answer.kind, "turn");
});

void test("the same turn keeps its evidence and may only add --resolves (T4, B6.2-B6.3)", () => {
  const previous = { ...record, resolves: ["r0"], finding_classes: { "follow-up": 1 } };
  const rows = [{ ...prior, run_id: "r0" }, previous];
  const changed = turn({ rows, record: { ...record, head: C } });
  assert.equal(
    message(changed.answer),
    "use the original result and evidence for review r2 or pass a new reviewer turn ID",
  );
  const resolving = turn({ rows, record: { ...record, head: C, resolves: ["r0", "r1"] } });
  assert.equal(
    message(resolving.answer),
    "use the original result and evidence for review r2 or pass a new reviewer turn ID; record the new report with <retry#1>",
  );
  assert.deepEqual(resolving.calls.at(-1), ["retry", previous, ["r0", "r1"]]);
  const amended = { ...record, finding_classes: { "follow-up": 1 } };
  const added = turn({ rows, record: { ...amended, resolves: ["r0", "r1"] } }).answer;
  assert.equal(added.kind, "turn");
  assert.deepEqual([added.saved, added.added], [["r0"], ["r1"]]);
  assert.deepEqual(added.effective, { ...previous, result: "findings" });
  const widened = turn({ rows, record: { ...amended, resolves: ["r1"], risk: "low" } }).answer;
  assert.equal(message(widened)?.startsWith("use the original result"), true);
  const filled = turn({ rows: [{ ...record, head: null, dirty: 0 }] }).answer;
  assert.equal(filled.kind === "turn" && filled.effective.head, B);
  const numeric = turn({
    rows: [{ ...record, dirty: 0, charge: true }],
    record: { ...record, charge: 1 },
  });
  assert.equal(numeric.answer.kind, "turn");
  const none = turn({
    rows: [{ ...record, resolves: [null] }],
    record: { ...record, resolves: ["bad id"] },
  });
  assert.equal(none.answer.kind === "turn" && none.answer.added.length, 0);
  assert.equal(turn({ rows: [{ ...record, resolves: "r0" }] }).answer.kind, "turn");
  const text = { rows: [{ ...record, resolves: "r0" }], record: { ...record, resolves: ["r1"] } };
  assert.throws(() => turn(text), Defer);
  assert.throws(() => turn({ record: { ...record, resolves: [1] } }), TypeError);
  // `previous.resolves or []`: a falsy stored value saves nothing.
  for (const stored of ["", 0, {}, false]) {
    const empty = turn({
      rows: [{ ...record, resolves: stored }],
      record: { ...record, resolves: ["r1"] },
    });
    assert.deepEqual(empty.answer.kind === "turn" && [empty.answer.saved, empty.answer.added], [
      [],
      ["r1"],
    ]);
  }
});

void test("review-round checks run in Python's order (T5)", () => {
  const fresh = turn(
    { record: { ...record, risk: "high" } },
    { historyContext: () => ({ implementer: "i1", risk: "low" }) },
  );
  assert.equal(fresh.answer.kind === "turn" && fresh.answer.effective.risk, "high");
  assert.equal(fresh.answer.kind === "turn" && fresh.answer.effective.implementer, "i1");
  assert.deepEqual(fresh.calls, [["checkoutHead"]]);
  const plain = turn({});
  assert.deepEqual(plain.calls, [["checkoutHead"], ["historyContext"]]);
  for (const input of [{ adjudicate: true }, { rows: [prior], rebaseFrom: C }]) {
    const asked = turn({ ...input, rows: [{ ...prior, head: C, base: D }] });
    assert.deepEqual(asked.calls.at(-1), ["implementerRuns"], JSON.stringify(input));
  }
  const implementer = turn(
    { rows: [prior], record: { ...record, resolves: ["r1"] } },
    { implementerRuns: () => new Set(["r2"]) },
  );
  assert.equal(
    message(implementer.answer),
    "implementer run r2 cannot record --resolves; request an independent review and record with <retry#2>",
  );
  const uncovered = turn(
    { rows: [prior], record: { ...record, delta_from: C } },
    { fullCoverage: () => false },
  );
  assert.equal(
    message(uncovered.answer),
    `record the review of ${C} first with clean-tree evidence on this base, or record a full review with <retry#2>`,
  );
  assert.deepEqual(uncovered.calls.at(-1), ["retry", { ...record, delta_from: null }, []]);
  const { base: _base, ...baseless } = record;
  assert.throws(() => turn({ record: { ...baseless, delta_from: C } }), TypeError);
  const ranged = turn(
    { rows: [prior], record: { ...record, delta_from: C, scope: "range-diff" } },
    { fullCoverage: () => false },
  );
  assert.equal(ranged.answer.kind, "turn");
  const clean: Row = { ...record, result: "clean" };
  const { finding_classes: _classes, ...unclassified } = clean;
  assert.equal(
    message(turn({ rows: [unclassified], record: { ...clean, finding_classes: {} } }).answer),
    "pass --finding-class for a review with findings",
  );
  const blocked = "pass only follow-up or accepted-risk --finding-class for a clean review";
  assert.equal(
    message(turn({ record: { ...clean, finding_classes: { security: 1 } } }).answer),
    blocked,
  );
  assert.equal(
    message(turn({ record: { ...clean, finding_classes: ["follow-up", 1] } }).answer),
    blocked,
  );
  assert.equal(
    message(turn({ record: { ...clean, finding_classes: "follow-up" } }).answer),
    blocked,
  );
  assert.equal(turn({ record: { ...clean, finding_classes: "" } }).answer.kind, "turn");
  assert.throws(() => turn({ record: clean }), TypeError);
  const ok = turn({ record: { ...clean, finding_classes: { "accepted-risk": 1 } } }).answer;
  assert.equal(ok.kind === "turn" && ok.effective.result, "clean");
  const unset = turn({ record: { ...record, result: "" } }).answer;
  assert.equal(unset.kind === "turn" && unset.effective.result, "findings");
});

void test("legacy run spellings project onto their only encoded key (R3)", () => {
  assert.deepEqual(
    legacyKeys([{ run_id: "a%2Fb" }, { worker_run: "c%2Fd", run_id: "x" }]),
    new Map([
      ["a/b", "a%2Fb"],
      ["c/d", "c%2Fd"],
    ]),
  );
  assert.deepEqual(legacyKeys([{ run_id: "a%2Fb" }, { run_id: "a%2fb" }]).size, 0);
  assert.deepEqual(legacyKeys([{ run_id: "a%2Fb" }, { run_id: "a/b", exact_run: true }]).size, 0);
  assert.deepEqual(legacyKeys([{ run_id: "a%252Fb" }]), new Map([["a/b", "a%252Fb"]]));
  const rows = [
    [1, { run_id: "a%2Fb", exact_run: true }],
    [2, { run_id: "a/b", resolves: ["a/b", 3] }],
    [3, { worker_run: "a/b", run_id: "z" }],
    [4, { run_id: "q", exact_run: 1 }],
  ] as const;
  assert.deepEqual(historical(rows), [
    rows[0],
    [2, { run_id: "a%2Fb", resolves: ["a%2Fb", 3] }],
    [3, { worker_run: "a%2Fb", run_id: "z" }],
    rows[3],
  ]);
  const plain = [[1, { run_id: "a/b" }]] as const;
  assert.equal(historical(plain), plain);
  // The incoming turn is exact, so its plain spelling is never folded.
  const spellings = [
    [1, { run_id: "a/b" }],
    [2, { run_id: "a%2Fb" }],
  ] as const;
  assert.equal(historical(spellings, { candidate: "a/b" }), spellings);
  assert.deepEqual(historical(spellings)[0], [1, { run_id: "a%2Fb" }]);
  const review = (run: string, head: string) => ({ event: "review-round", run_id: run, head });
  const differs = [
    [1, review("a/b", B)],
    [2, { ...review("a%2Fb", C), exact_run: true }],
  ] as const;
  assert.deepEqual(historical(differs, { evidence: roundEvidence }), differs);
  const agrees = [
    [1, review("a/b", B)],
    [2, { ...review("a%2Fb", B), exact_run: true }],
  ] as const;
  assert.deepEqual(historical(agrees, { evidence: roundEvidence })[0], [1, review("a%2Fb", B)]);
});

void test("round evidence reads falsy values as None and the result as findings (T3.4)", () => {
  assert.deepEqual(roundEvidence({ base: 0, head: "", delta_from: [], scope: {}, result: "" }), [
    null,
    null,
    null,
    null,
    null,
    null,
    "findings",
    null,
    null,
    null,
  ]);
  assert.deepEqual(
    roundEvidence({ result: "clean", items: [1], finding_classes: { a: 1 } }).slice(6),
    ["clean", { a: 1 }, null, [1]],
  );
  assert.equal(
    movedReview([], record, () => false),
    undefined,
  );
  assert.equal(pyEquals([true, { a: 1.0 }], [1, { a: 1 }]), true);
  assert.equal(pyEquals({ a: null }, {}), false);
  assert.equal(pyEquals(undefined, null), true);
  assert.equal(pyEquals("1", 1), false);
  assert.equal(pyEquals([1], [1, 2]), false);
  assert.equal(pyEquals([null], []), false);
  assert.equal(pyEquals({ a: null }, { b: null }), false);
});

void test("a turn after a cap decision needs the complete final range (T1.4, CO1, CO2)", () => {
  const rows = [{ ...record, cap_decision: "land" }];
  assert.throws(() => turn({ rows }), TypeError);
  const full = turn({ rows, coordinates: { base: A, head: B.toUpperCase() } });
  assert.equal(full.answer.kind, "turn");
  const head = (value: unknown) =>
    message(turn({ rows, coordinates: { base: A, head: value } }).answer);
  const advice = ": pass --head with the full reviewed commit SHA and rerun review-round";
  assert.equal(head("bogus"), `--head 'bogus'${advice}`);
  assert.equal(head(""), `--head ''${advice}`);
  assert.equal(head("it's\n"), `--head "it's\\n"${advice}`);
  assert.equal(head(null), `--head missing${advice}`);
  assert.equal(head(undefined), `--head missing${advice}`);
  assert.equal(head(`${B}\u0130`), `--head '${B}\u0130'${advice}`);
  assert.throws(() => turn({ rows, coordinates: { base: A, head: 7 } }), TypeError);
  for (const base of [undefined, null, ""]) {
    const partial = turn({ rows, coordinates: { base, head: B } });
    assert.equal(message(partial.answer), "record the complete final range with <retry#0>");
    assert.deepEqual(partial.calls, [["retry", rows[0], []]]);
  }
});

void test("a staged candidate binds instead of reading the checkout head (T1.5)", () => {
  const bound = turn({ record: { ...record, _candidate: true } });
  const { _candidate: _dropped, ...plain } = { ...record, _candidate: true };
  assert.deepEqual(bound.calls[0], ["bindCandidate", plain, {}]);
  assert.equal(bound.answer.kind === "turn" && bound.answer.record.bound, 1);
  assert.equal(bound.answer.kind === "turn" && "_candidate" in bound.answer.record, false);
  assert.equal(
    bound.calls.some(([name]) => name === "checkoutHead"),
    false,
  );
  const stale = turn({ record: { ...record, _candidate: true } }, { bindCandidate: () => "stale" });
  assert.equal(message(stale.answer), "stale");
});

void test("an automatic merge chain resolves the reviewed source (T2.8)", () => {
  const rows = [{ ...prior, head: C, base: D }];
  const options = { chain_automatic_merges: true };
  const merged = turn({ rows, mergeFrom: C, options });
  assert.ok(merged.answer.kind === "turn");
  assert.deepEqual(
    [merged.answer.record.old_base, merged.answer.record.old_head, merged.answer.requested],
    [C, D, [A, B]],
  );
  const asked = merged.calls.find(([name]) => name === "mergeRequest");
  assert.deepEqual(asked?.[1], { ...record, scope: "merge-resolution", old_base: D, old_head: C });
  const unchained = turn({ rows, mergeFrom: C }).answer;
  assert.equal(unchained.kind === "turn" && unchained.requested, undefined);
  const refused = turn(
    { rows, mergeFrom: C, options },
    { mergeRequest: () => "review the full range" },
  );
  assert.equal(message(refused.answer), "review the full range");
  const { base: _base, ...headless } = record;
  const missing = setup();
  assert.throws(
    () =>
      reviewTurn(
        { record: headless, rows, peers: [], options, adjudicate: false, mergeFrom: C },
        missing.hooks,
      ),
    TypeError,
  );
  assert.equal(
    missing.calls.some(([name]) => name === "mergeRequest"),
    false,
  );
});

void test("a correction turn rereads the target before any check (T5.1)", () => {
  for (const input of [
    { options: { post_cap_fix_review: "once" } },
    { rows: [{ ...record, cap_cycle: "c1" }] },
  ]) {
    const changed = turn(input, { sameTarget: () => false });
    assert.equal(
      message(changed.answer),
      "target changed; fetch the current target and rerun review-round",
    );
    assert.equal(
      message(turn(input, { sameTarget: () => "gather failed" }).answer),
      "gather failed",
    );
    const same = turn(input);
    assert.equal(same.answer.kind, "turn");
    assert.ok(same.calls.some(([name]) => name === "sameTarget"));
  }
  assert.equal(
    turn({}).calls.some(([name]) => name === "sameTarget"),
    false,
  );
});

void test("an unhashable repo raises Python's TypeError before any turn rule (T1)", () => {
  for (const repo of [["x"], { x: 1 }])
    assert.throws(
      () => turn({ record: { ...record, repo } }),
      (error) => error instanceof PythonRaises && error.python === "TypeError",
    );
});
