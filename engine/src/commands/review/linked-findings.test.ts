// #1716 for B7: a finding belongs to the code, not to the ref it was recorded under. The PR's and its
// linked issues' reviews are read together in ledger order under the PR's rule (`openFindings`): a
// blocking finding clears only through an eligible --resolves of its run, recorded under the PR or
// the issue, and a later clean round alone clears nothing. A finding from another PR of the issue is
// left out only on proof, and a hold names the ref, run and head that block with the command that
// resolves them. Each round counts only its own ref's rounds, and an issue holds exactly the rows
// Python's linked-issue check calls blocking, until a --resolves or the proof clears them (#1729 r1).
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { loadCatalog } from "../../reviewer-selection/catalog.ts";
import {
  disqualifiedRuns,
  holdAction,
  linkedFindings,
  linkedResolutions,
  openFindings,
} from "./entry.ts";
import type { Independence, Recorded, Row } from "./entry.ts";
import {
  BASE,
  CASES,
  H1,
  H2,
  independence,
  OPTIONS,
  round,
  runsOf,
  UNRECORDED,
} from "./lineage-findings-cases.test.ts";
import { Defer } from "./report-text.ts";

const PR = "7";
const ISSUE = "issue-5";
const security = { finding_classes: { security: 1 } };
/** The rows in ledger order, each under its ref. */
const recorded = (...rows: Row[]): Recorded[] =>
  rows.map((row, at) => ({ at, ref: String(row.ref), row }));
const onIssue = (row: Row): Row => ({ ...row, ref: ISSUE });
/** The PR's and the issues' rounds. */
const split = (all: readonly Recorded[]) => ({
  pr: all.filter(({ ref }) => ref === PR),
  issues: all.filter(({ ref }) => ref !== PR),
});
/** The verdict over `rows`, split into the PR's and the issues' reviews, landing on BASE..`head`. */
function judge(
  rows: Row[],
  authors: readonly string[] = [],
  head = H2,
  foreign?: (f: Recorded) => boolean,
  verifier: Independence = independence(authors),
) {
  const input = {
    ...split(recorded(...rows)),
    landing: { base: BASE, head },
    options: OPTIONS,
    independence: verifier,
  };
  return linkedFindings(input, foreign);
}
const held = (verdict: ReturnType<typeof judge>) =>
  verdict.holds.map(({ run }) => run ?? UNRECORDED);

const finding = onIssue(round("r1", "findings", [BASE, H1], security));

void test("case 1: a finding on the issue holds under a later clean PR round, and lands once a PR round resolves it", () => {
  const later = round("r2", "clean", [BASE, H2]);
  assert.deepEqual(held(judge([finding, later])), ["r1"]);
  const resolving = round("r3", "clean", [BASE, H2], { resolves: ["r1"] });
  assert.deepEqual(held(judge([finding, later, resolving])), []);
});

void test("case 2: a clean issue round without --resolves holds; one that resolves the finding lands", () => {
  const clean = onIssue(round("r2", "clean", [BASE, H2]));
  assert.deepEqual(held(judge([finding, clean, round("r3", "clean", [BASE, H2])])), ["r1"]);
  const resolving = onIssue(round("r2", "clean", [BASE, H2], { resolves: ["r1"] }));
  assert.deepEqual(held(judge([finding, resolving, round("r3", "clean", [BASE, H2])])), []);
});

void test("case 3: a finding newer than every review holds, as the PR rule holds it", () => {
  const clean = round("r1", "clean", [BASE, H1]);
  const newer = onIssue(round("r2", "findings", [BASE, H2], security));
  assert.deepEqual(held(judge([clean, round("r3", "clean", [BASE, H1]), newer], [], H1)), ["r2"]);
});

void test("case 4: another PR's findings on the issue hold, older or newer, unless the proof port says they are its own", () => {
  const older = onIssue(round("x1", "findings", [BASE, H1], security));
  const newer = onIssue(round("x2", "findings", [BASE, H1], security));
  const rows = [older, round("r2", "clean", [BASE, H2]), newer];
  assert.deepEqual(held(judge(rows)), ["x1", "x2"]);
  const theirs = (f: Recorded) => f.row.run_id === "x2";
  const verdict = judge(rows, [], H2, theirs);
  assert.deepEqual([held(verdict), verdict.ignored.map(({ run }) => run)], [["x1"], ["x2"]]);
  // Only an issue's row can belong to another PR: the PR's own findings never leave.
  const own = round("p1", "findings", [BASE, H1], security);
  assert.deepEqual(held(judge([own, round("r2", "clean", [BASE, H2])], [], H2, () => true)), [
    "p1",
  ]);
});

/** A catalog whose implementer and reviewer share a family. */
function oneFamily(): () => ReturnType<typeof loadCatalog> {
  const folder = mkdtempSync(join(tmpdir(), "ao-linked-"));
  const path = join(folder, "catalog.yaml");
  writeFileSync(path, "models:\n  - {id: impl-x, family: f1}\n  - {id: rev-y, family: f1}\n");
  return () => loadCatalog(path, join(folder, "assets.yaml"));
}

void test("a --resolves clears nothing from an author's run, a same-family pair without its relation, a delta, a dirty tree, a round with blocking findings left, or a round before the finding", () => {
  const resolves = { resolves: ["r1"] };
  const by = (extra: Row) => round("r3", "clean", [BASE, H2], { ...resolves, ...extra });
  const pair = { implementer: "impl-x", model: "rev-y" };
  const unrelated = by(pair);
  const catalog = oneFamily();
  assert.deepEqual(disqualifiedRuns([unrelated], catalog), ["r3"]);
  assert.deepEqual(disqualifiedRuns([by({ ...pair, relation: "same-family" })], catalog), []);
  // Each case's authors, and the runs it holds besides r1: a resolver's own blocking finding holds.
  const cases: readonly (readonly [string, Row[], readonly string[], string[]?])[] = [
    ["an author's run", [finding, by({})], ["r3"]],
    [
      "a same-family pair without the relation",
      [finding, unrelated],
      disqualifiedRuns([unrelated], catalog),
    ],
    ["a delta of a blocking finding", [finding, by({ delta_from: H1 })], []],
    ["a dirty tree", [finding, by({ dirty: true })], []],
    [
      "blocking findings left",
      [finding, round("r3", "findings", [BASE, H2], { ...resolves, ...security })],
      [],
      ["r3"],
    ],
    ["a round before the finding", [by({}), finding], []],
  ];
  for (const [name, rows, authors, also = []] of cases)
    assert.deepEqual(held(judge(rows, authors)), ["r1", ...also], name);
  assert.deepEqual(held(judge([finding, by({ ...pair, relation: "same-family" })])), []);
});

void test("without linked issues the verdict holds exactly what the PR rule holds today", () => {
  for (const { name, rows, options = OPTIONS, authors = [] } of CASES) {
    const input = {
      pr: recorded(...rows),
      issues: [],
      landing: rows.at(-1) ?? {},
      options,
      independence: independence(authors),
    };
    const verdict = linkedFindings(input);
    const today = openFindings(rows, options, independence(authors));
    assert.deepEqual(held(verdict), runsOf(today), name);
    assert.deepEqual(verdict.ignored, [], name);
  }
});

void test("a hold names each blocking ref, run and head and prints the resolving command; without the command port it defers", () => {
  const verdict = judge([finding, round("r2", "clean", [BASE, H2])]);
  assert.deepEqual(verdict.holds, [{ ref: ISSUE, run: "r1", base: BASE, head: H1 }]);
  assert.throws(() => holdAction(verdict), Defer);
  const fix = (runs: readonly string[]) =>
    `orch.py review-round --ref ${PR} --run-id "$REVIEW_RUN_ID" ${runs.map((run) => `--resolves ${run}`).join(" ")}`;
  assert.deepEqual(holdAction(verdict, fix), {
    lines: [`review findings: r1 on ${ISSUE} at ${BASE}..${H1}`],
    action: `hold landing; resolve the findings with orch.py review-round --ref ${PR} --run-id "$REVIEW_RUN_ID" --resolves r1`,
  });
  assert.equal(
    holdAction(judge([finding, round("r3", "clean", [BASE, H2], { resolves: ["r1"] })]), fix),
    undefined,
  );
});

void test("a hold names only a ref and a run of plain text from the ledger, else it defers", () => {
  const fix = () => "orch.py review-round";
  const later = round("r2", "clean", [BASE, H2]);
  const spaced = { ...finding, ref: "issue 5; rm -rf" };
  const odd = judge([spaced, later]);
  assert.deepEqual(held(odd), ["r1"]);
  assert.throws(() => holdAction(odd, fix), Defer);
  const unrecorded = Object.fromEntries(
    Object.entries(finding).filter(([key]) => key !== "run_id"),
  );
  const nameless = judge([unrecorded, later]);
  assert.equal(nameless.holds.length, 1);
  assert.throws(() => holdAction(nameless, fix), Defer);
  const escaped = judge([{ ...finding, run_id: "r1%0a" }, later]);
  assert.throws(() => holdAction(escaped, fix), Defer);
  // Unexecuted items no review verified hold without a range: the hold names no range, so it defers.
  const items = { unexecuted: ["tests"], base: null, head: null };
  const pending = judge([round("u1", "clean", [BASE, H1], items), later]);
  assert.deepEqual(held(pending), ["u1"]);
  assert.throws(() => holdAction(pending, fix), Defer);
});

void test("a run recorded under both the issue and the PR defers: a --resolves of it names no one finding (r1 F4)", () => {
  const same = round("r1", "findings", [BASE, H1], security);
  assert.throws(() => judge([finding, same, round("r2", "clean", [BASE, H2])]), Defer);
  const turn = { ref: PR, row: round("r3", "clean", [BASE, H1]) };
  const rows = split(recorded(finding, same));
  const check = () =>
    linkedResolutions(
      turn,
      ["r1"],
      rows,
      OPTIONS,
      () => "retry",
      () => undefined,
    );
  assert.throws(check, Defer);
});

void test("a run recorded twice under one ref holds on each row and is resolved once", () => {
  const fix = (runs: readonly string[]) => runs.map((id) => `--resolves ${id}`).join(" ");
  const again = onIssue(round("r1", "findings", [BASE, H1], security));
  const verdict = judge([finding, again, round("r2", "clean", [BASE, H2])]);
  assert.deepEqual(held(verdict), ["r1", "r1"]);
  assert.equal(
    holdAction(verdict, fix)?.action,
    "hold landing; resolve the findings with --resolves r1",
  );
  const turn = { ref: PR, row: round("r3", "clean", [BASE, H1]) };
  const ranges = () => "checked";
  const rows = split(recorded(finding, again));
  assert.equal(
    linkedResolutions(turn, ["r1"], rows, OPTIONS, () => "retry", ranges),
    "checked",
  );
});

const other = { finding_classes: { other: 1 } };
const issueClean = (id: string, range: readonly [string, string]) =>
  onIssue(round(id, "clean", range));

void test("a PR finding's round counts only the PR's rounds: two clean issue rounds before it keep it blocking (r1 F1)", () => {
  const rows = [
    issueClean("i1", [BASE, H1]),
    issueClean("i2", [BASE, H2]),
    round("p1", "findings", [BASE, H1], other),
    round("p2", "clean", [BASE, H2]),
  ];
  // Counted over all four rows, p1 would be the third round: at the cap, `other` stops blocking.
  assert.deepEqual(held(judge(rows)), ["p1"]);
  assert.deepEqual(
    held(judge([...rows, round("p3", "clean", [BASE, H1], { resolves: ["p1"] })])),
    [],
  );
});

void test("a verifier reads only its own ref's reviews (r1 F1)", () => {
  const items = { unexecuted: ["tests"] };
  const gap = round("u1", "clean", [BASE, H1], items);
  const ownOnly: Independence = {
    authors: new Set(),
    verifies: (row, reviewed) => reviewed.every((review) => review.ref === row.ref),
  };
  const verified = [gap, issueClean("i1", [BASE, H2]), round("p2", "clean", [BASE, H1])];
  assert.deepEqual(held(judge(verified, [], H2, undefined, ownOnly)), []);
});

void test("a PR's finding or unexecuted items clear only through the PR's rounds: an issue round's --resolves of them holds, and records nothing (#1729 r2 F1)", () => {
  const own = round("r1", "findings", [BASE, H1], security);
  const gap = round("u1", "clean", [BASE, H1], { unexecuted: ["tests"] });
  const chain = (target: Row) => [
    target,
    issueClean("r2", [BASE, H2]),
    onIssue(round("r3", "clean", [BASE, H1], { resolves: [target.run_id] })),
  ];
  assert.deepEqual(held(judge(chain(own))), ["r1"]);
  assert.deepEqual(held(judge(chain(gap))), ["u1"]);
  // A full clean issue review of the PR's range verifies nothing either. On the PR, a review that is
  // not full verifies them only through an explicit --resolves.
  assert.deepEqual(held(judge([gap, issueClean("i2", [BASE, H1])])), ["u1"]);
  const partial = (extra: Row = {}) =>
    round("p5", "findings", [BASE, H1], { finding_classes: { "follow-up": 1 }, ...extra });
  assert.deepEqual(held(judge([gap, partial()])), ["u1"]);
  assert.deepEqual(held(judge([gap, partial({ resolves: ["u1"] })])), []);
  // A PR round's --resolves clears each; an issue round's still clears an issue's finding (case 2).
  for (const target of [own, gap]) {
    const resolving = round("r4", "clean", [BASE, H1], { resolves: [target.run_id] });
    assert.deepEqual(held(judge([...chain(target), resolving])), [], String(target.run_id));
  }
  const seen: unknown[] = [];
  const ranges = (pairs: readonly (readonly [number, Row])[]) => {
    seen.push(pairs.map(([n, row]) => [n, row.run_id]));
    return undefined;
  };
  const theirs = onIssue(round("f1", "findings", [BASE, H1], security));
  const rows = split(recorded(own, issueClean("r2", [BASE, H2]), theirs));
  const turn = (ref: string) => ({ ref, row: round("r3", "clean", [BASE, H1]) });
  const check = (ref: string, runs: readonly string[]) =>
    linkedResolutions(turn(ref), runs, rows, OPTIONS, () => "<retry>", ranges);
  const refused = check(ISSUE, ["r1"]);
  assert.ok(refused !== undefined);
  assert.ok(refused.startsWith("--resolves r1 requires an earlier findings run"), refused);
  assert.deepEqual(seen, []);
  assert.equal(check(ISSUE, ["f1"]), undefined);
  assert.equal(check(PR, ["r1", "f1"]), undefined);
  assert.deepEqual(seen, [
    [[2, "f1"]],
    [
      [1, "r1"],
      [2, "f1"],
    ],
  ]);
});

void test("an issue holds each row Python's linked-issue check calls blocking, whatever its tree, range or outcome (r1 F2)", () => {
  const later = round("r2", "clean", [BASE, H2]);
  const resolving = (run: unknown) => round("r3", "clean", [BASE, H1], { resolves: [run] });
  const followUp = onIssue(
    round("f1", "findings", [BASE, H1], { finding_classes: { "follow-up": 1 } }),
  );
  // Only a findings round on a committed clean tree is a resolution target: a --resolves clears it.
  assert.deepEqual(held(judge([followUp, later])), ["f1"]);
  assert.deepEqual(held(judge([followUp, later, resolving("f1")])), []);
  const stuck: readonly Row[] = [
    onIssue(round("d1", "findings", [BASE, H1], { ...security, dirty: true })),
    onIssue({ ...round("n1", "findings", [BASE, H1], security), base: null, head: null }),
    onIssue(round("b1", "clean", [BASE, H1], { blocking: true })),
    onIssue(round("l1", "clean", [BASE, H1], { findings: ["x"] })),
    // Python lowers each blocking result: on a dirty tree it blocks there, as no PR rule would. Of
    // the letters that are not ASCII only the Kelvin sign lowers to one, to k in Python and here.
    ...["Findings", "BLOCKING", "blocked", "Fail", "failed", "Redesign", "BLOC\u212aED"].map(
      (result, at) => onIssue(round(`c${at}`, result, [BASE, H1], { dirty: true })),
    ),
  ];
  for (const row of stuck) {
    const name = String(row.run_id);
    assert.deepEqual(held(judge([row, later])), [row.run_id], name);
    assert.deepEqual(held(judge([row, later, resolving(row.run_id)])), [row.run_id], name);
    const theirs = judge([row, later], [], H2, () => true);
    assert.deepEqual(
      [held(theirs), theirs.ignored.map(({ run }) => run)],
      [[], [row.run_id]],
      name,
    );
  }
  // Other results on a dirty tree hold nothing on the issue either, a ligature included.
  const quiet = ["clean", "regression", "design-gap", "Clean", "\ufb01ndings"].map((result, at) =>
    onIssue(round(`q${at}`, result, [BASE, H1], { dirty: true })),
  );
  quiet.push(onIssue(round("q9", "clean", [BASE, H1], { dirty: true, findings: [] })));
  assert.deepEqual(held(judge([...quiet, later])), []);
  // On the PR the PR rule stays: a dirty tree's or a follow-up's finding holds nothing there.
  const own = [{ ...followUp, ref: PR }, { ...stuck[0], ref: PR }, later];
  assert.deepEqual(held(judge(own)), []);
});

void test("a hold whose base or head is no commit defers before it builds the command (r1 F5, r2 F3)", () => {
  const built: unknown[] = [];
  const fix = (runs: readonly string[]) => {
    built.push(runs);
    return "orch.py review-round";
  };
  const half = { unexecuted: ["tests"], base: null };
  const verdict = judge([round("u2", "clean", [BASE, H1], half), round("r2", "clean", [BASE, H2])]);
  assert.deepEqual(verdict.holds, [{ ref: PR, run: "u2", base: null, head: H1 }]);
  assert.throws(() => holdAction(verdict, fix), Defer);
  const whole = { ref: PR, run: "r1", base: BASE, head: H1 };
  for (const head of [null, undefined, "HEAD", `${H1}0`]) {
    const holds = [whole, { ...whole, head }];
    assert.throws(() => holdAction({ holds, ignored: [] }, fix), Defer, String(head));
  }
  assert.deepEqual(built, []);
  assert.ok(holdAction({ holds: [whole], ignored: [] }, fix) !== undefined);
  assert.deepEqual(built, [["r1"]]);
});

void test("a PR round's --resolves over the linked rounds counts each round in its own ref, then runs the range check on the pairs (r1 F1, F3)", () => {
  const followups = { ...OPTIONS, block_followups_before_cap: true };
  const rows = split(
    recorded(
      issueClean("i1", [BASE, H1]),
      issueClean("i2", [BASE, H2]),
      finding,
      round("p1", "findings", [BASE, H1], other),
    ),
  );
  const seen: unknown[] = [];
  const ranges = (pairs: readonly (readonly [number, Row])[]) => {
    seen.push(pairs.map(([n, row]) => [n, row.run_id]));
    return "outside the range";
  };
  // The PR's second round still has follow-ups before the cap: it resolves nothing, as Python rules.
  const partial = round("p2", "findings", [BASE, H1], { finding_classes: { "follow-up": 1 } });
  const refused = linkedResolutions(
    { ref: PR, row: partial },
    ["p1"],
    rows,
    followups,
    () => "<retry>",
    ranges,
  );
  assert.ok(refused !== undefined);
  assert.ok(refused.startsWith("review p2 needs a clean or non-blocking result"), refused);
  assert.ok(refused.includes("block_followups_before_cap is enabled"), refused);
  assert.deepEqual(seen, []);
  // A clean one passes the issue's and the PR's findings, each at its own ref's round, to the range check.
  const clean = { ref: PR, row: round("p2", "clean", [BASE, H1]) };
  const verdict = linkedResolutions(clean, ["r1", "p1"], rows, OPTIONS, () => "<retry>", ranges);
  assert.equal(verdict, "outside the range");
  assert.deepEqual(seen, [
    [
      [3, "r1"],
      [1, "p1"],
    ],
  ]);
  // Each ref's rounds count in ledger order, however the caller passes them.
  const shuffled = { pr: rows.pr.toReversed(), issues: rows.issues.toReversed() };
  linkedResolutions(clean, ["r1", "p1"], shuffled, OPTIONS, () => "<retry>", ranges);
  assert.deepEqual(seen[1], seen[0]);
  const none = linkedResolutions(clean, [], rows, OPTIONS, () => "<retry>", ranges);
  assert.equal(none, undefined);
  assert.equal(seen.length, 2);
});
