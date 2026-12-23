// lineageRun's order with fake ports (cases.md LW1-LW6): the cap step's hook asks the start once, for
// its row, and hands back the start; after the append the notice and a certification warning print
// once each; a repeated run ID (an amend that writes a row too), a row without string keys and an
// outcome the report raises certify nothing; and the round's coverage reads the rounds before it, and
// its open findings too, under the turn's review options. A closing row closes its PR after the
// certification, a replayed one too, and its note prints once (L1).
import assert from "node:assert/strict";
import { test } from "node:test";

import { lineageRun } from "./entry.ts";
import type { LineageStart, RecordedTurn, RoundLineage, Row, Started } from "./entry.ts";

const sha = (char: string) => char.repeat(40);
const [A, B, C] = [sha("a"), sha("b"), sha("c")];
const OPTIONS = { max_rounds: 3, stop_on_regression: false, after_cap_blocking: [] };
const REPAIR =
  "the round stands and its blobs stay uncertified; check or rebuild the state store, and a later clean round certifies them";
const FAILED = `certified blobs not recorded (the state store failed); ${REPAIR}`;
const NOT_CLOSED =
  "lineage: redesign close not recorded (the state store failed); the round stands, and the redesign starts without this PR's lineage";
const row: Row = {
  event: "review-round",
  repo: "o/r",
  ref: "PR-1",
  run_id: "r1",
  base: A,
  head: B,
  dirty: false,
  result: "clean",
};
type Recorded = Extract<RecordedTurn, { kind: "recorded" }>;
const turn = (overrides: Partial<Recorded> = {}): Recorded => ({
  kind: "recorded",
  n: 1,
  row,
  record: row,
  ci: { lines: [], failed: [], fixes: [] },
  report: { snapshot: undefined, total: 0, rung: undefined },
  written: true,
  repeated: false,
  fixRound: false,
  earlier: [],
  ...overrides,
});
const root: LineageStart = {
  status: "lineage",
  lineageId: "~".padEnd(33, "0"),
  depth: 0,
  epoch: 0,
  version: 1,
  round: 1,
  scopeRatchet: false,
};

/** Ports whose writer refuses with a broken store's reason, so each certification is visible. */
function fake(started: Started = {}) {
  const [warned, asked, opened, closed]: [string[], Row[], number[], number[]] = [[], [], [], []];
  const refused = { ok: false, reason: "state-store-error", detail: "/abs\n" } as const;
  const lineage: RoundLineage = {
    start: (given) => (asked.push(given), started),
    certify: { writer: () => (opened.push(1), refused), observe: () => [], nowMs: () => 1 },
    close: { writer: () => (closed.push(1), refused), metrics: () => undefined, nowMs: () => 1 },
    warn: (line) => warned.push(line),
  };
  return { lineage, warned, asked, opened, closed };
}

void test("without lineage there is no hook and nothing runs after the append", () => {
  const run = lineageRun(undefined);
  assert.equal(run.start, undefined);
  run.after(turn(), OPTIONS);
});

void test("the hook asks the start for its row and hands it back; the notice prints after the append, once (LW1, LW2)", () => {
  const { lineage, warned, asked, opened } = fake({ start: root, notice: "N" });
  const run = lineageRun(lineage);
  assert.equal(run.start?.(row), root);
  assert.deepEqual([asked, warned], [[row], []]);
  run.after(turn(), OPTIONS);
  assert.deepEqual([warned, opened.length], [["N", FAILED], 1]);
  // A first round without a start says why and seeds nothing.
  const none = fake({ notice: "M" });
  const later = lineageRun(none.lineage);
  assert.equal(later.start?.(row), undefined);
  later.after(turn({ row: { ...row, result: "findings" } }), OPTIONS);
  assert.deepEqual([none.warned, none.opened], [["M"], []]);
  // A turn that never asked prints no notice.
  const quiet = fake({ notice: "unasked" });
  lineageRun(quiet.lineage).after(turn(), OPTIONS);
  assert.deepEqual(quiet.warned, [FAILED]);
});

void test("a repeated run ID, a row without string keys and an outcome the report raises certify nothing (LW5, r1 F1)", () => {
  const cases: [string, Recorded][] = [
    ["replayed", turn({ repeated: true, written: false })],
    // `--resolves` on a recorded run writes a row from the earlier one, its range included.
    ["amended", turn({ repeated: true, written: true })],
    ["repo", turn({ row: { ...row, repo: 7 } })],
    ["ref", turn({ row: { ...row, ref: null } })],
    ["cap round", turn({ row: { ...row, _cap_round: "x" } })],
    ["findings", turn({ row: { ...row, result: "findings" } })],
  ];
  for (const [name, recorded] of cases) {
    const { lineage, warned, opened } = fake();
    lineageRun(lineage).after(recorded, OPTIONS);
    assert.deepEqual([warned, opened], [[], []], name);
  }
});

void test("the round's coverage reads the rounds before it (LW4)", () => {
  const delta = { ...row, run_id: "r2", head: C, delta_from: B };
  const covered = fake();
  lineageRun(covered.lineage).after(turn({ n: 2, row: delta, earlier: [row] }), OPTIONS);
  assert.deepEqual(covered.opened, [1]);
  const alone = fake();
  lineageRun(alone.lineage).after(turn({ n: 2, row: delta }), OPTIONS);
  assert.deepEqual(alone.opened, []);
});

void test("the turn's review options judge an earlier round's findings (CRA P1-1)", () => {
  const followUp = { ...row, result: "findings", finding_classes: { "follow-up": 1 } };
  const recorded = turn({ n: 2, row: { ...row, run_id: "r2" }, earlier: [followUp] });
  const plain = fake();
  lineageRun(plain.lineage).after(recorded, OPTIONS);
  assert.deepEqual(plain.opened, [1]);
  const strict = fake();
  lineageRun(strict.lineage).after(recorded, { ...OPTIONS, block_followups_before_cap: true });
  assert.deepEqual([strict.opened, strict.warned], [[], []]);
});

void test("a closing row closes its PR after the certification, a replayed one too; its note prints once (L1)", () => {
  const redesign = {
    ...row,
    run_id: "r2",
    result: "design-gap",
    finding_classes: { security: 1 },
    carb_decision: "redesign-required",
  };
  for (const repeated of [false, true]) {
    const { lineage, warned, opened, closed } = fake({ notice: "N" });
    const run = lineageRun(lineage);
    run.start?.(row);
    run.after(turn({ n: 2, row: redesign, earlier: [row], repeated }), OPTIONS);
    assert.deepEqual([opened, closed, warned], [[], [1], ["N", NOT_CLOSED]], String(repeated));
  }
  // A clean round certifies and never closes; a row without string keys does neither.
  const plain = fake();
  lineageRun(plain.lineage).after(turn(), OPTIONS);
  assert.deepEqual([plain.opened, plain.closed, plain.warned], [[1], [], [FAILED]]);
  const keyless = fake();
  lineageRun(keyless.lineage).after(turn({ row: { ...redesign, ref: null } }), OPTIONS);
  assert.deepEqual([keyless.closed, keyless.warned], [[], []]);
});
