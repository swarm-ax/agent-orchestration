// #1716 for B7: a finding belongs to the code, not to the ref it was recorded under. The PR's and its
// linked issues' reviews are read together in ledger order under the PR's rule (`openFindings`): a
// blocking finding clears only through an eligible --resolves of its run, recorded under the PR or
// the issue, and a later clean round alone clears nothing. A finding from another PR of the issue is
// left out only on proof, and a hold names the ref, run and head that block with the command that
// resolves them.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { loadCatalog } from "../../reviewer-selection/catalog.ts";
import { disqualifiedRuns, holdAction, linkedFindings, openFindings } from "./entry.ts";
import type { Recorded, Row } from "./entry.ts";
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
/** The verdict over `rows`, split into the PR's and the issues' reviews, landing on BASE..`head`. */
function judge(
  rows: Row[],
  authors: readonly string[] = [],
  head = H2,
  foreign?: (f: Recorded) => boolean,
) {
  const all = recorded(...rows);
  const input = {
    pr: all.filter(({ ref }) => ref === PR),
    issues: all.filter(({ ref }) => ref !== PR),
    landing: { base: BASE, head },
    options: OPTIONS,
    independence: independence(authors),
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
  const pending = judge([onIssue(round("u1", "clean", [BASE, H1], items)), later]);
  assert.deepEqual(held(pending), ["u1"]);
  assert.throws(() => holdAction(pending, fix), Defer);
});

void test("a run recorded under the issue and the PR holds on each and is resolved once", () => {
  const fix = (runs: readonly string[]) => runs.map((id) => `--resolves ${id}`).join(" ");
  const same = round("r1", "findings", [BASE, H1], security);
  const verdict = judge([finding, same, round("r2", "clean", [BASE, H2])]);
  assert.deepEqual(
    verdict.holds.map(({ ref }) => ref),
    [ISSUE, PR],
  );
  assert.deepEqual(holdAction(verdict, fix), {
    lines: [ISSUE, PR].map((ref) => `review findings: r1 on ${ref} at ${BASE}..${H1}`),
    action: "hold landing; resolve the findings with --resolves r1",
  });
});
