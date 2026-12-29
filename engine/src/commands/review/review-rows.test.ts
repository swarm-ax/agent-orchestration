// `_review_rows` on the record path over decoded entries: name and ref matching, the peer rounds
// under the cap key, legacy run spellings, `remember_round` and the raw-row checks of `attach`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { pyJsonLoads } from "../landing/forge/py-json.ts";
import type { PyObject } from "../landing/forge/py-json.ts";
import type { Entry } from "./ledger-read.ts";
import { Defer } from "./report-text.ts";
import { capRefKey, reviewRows } from "./review-rows.ts";
import type { RoundsInput } from "./review-rows.ts";

const [A, B, C] = ["a", "b", "c"].map((char) => char.repeat(40));
const entries = (...rows: object[]): Entry[] =>
  rows.map((row, pos) => [pos, pyJsonLoads(JSON.stringify(row)) as PyObject]);
const round = (run: string, extra: object = {}) => ({
  event: "review-round",
  repo: "o/r",
  ref: "PR-7",
  run_id: run,
  ...extra,
});
const INPUT: RoundsInput = {
  repo: "o/r",
  ref: "PR-7",
  event: "review-round",
  names: new Set(["o/r"]),
  aliases: new Map([["old", "o/r"]]),
  candidate: "r9",
  shadowMatch: (_row, admitted) => admitted,
};
const rows = (input: Partial<RoundsInput>, ...given: object[]) => {
  const result = reviewRows(entries(...given), { ...INPUT, ...input });
  assert.equal(result.kind, "rows");
  return result;
};

void test("cap_ref_key: one key for each spelling of a pull request number", () => {
  const cases: [unknown, string | undefined][] = [
    ["PR-7", "PR-7"],
    ["pr-007", "PR-7"],
    ["Pr-0", "PR-0"],
    ["github.com/o/r#7", "PR-7"],
    [" github.com/o/r#0012 ", "PR-12"],
    ["\nPR-7\t", "PR-7"],
    ["a\nb#7", "a-b#7"],
    ["#7", "PR-7"],
    ["x#", "x#"],
    ["pr-", "pr"],
    ["\u3000PR-9\u3000", "PR-9"],
    ["PR-\u0661", "PR"],
    ["https://github.com/o/r/pull/7", "https:-github.com-o-r-pull-7"],
    ["PR-7a", "PR-7a"],
    ["issue-3", "issue-3"],
    ["  ", undefined],
    [7, undefined],
    [null, undefined],
  ];
  for (const [ref, key] of cases) assert.equal(capRefKey(ref), key, JSON.stringify(ref));
});

void test("rounds of the ref and repo names in ledger order; others are skipped", () => {
  const result = rows(
    {},
    round("r1"),
    round("r2", { repo: "x/old" }),
    round("r3", { repo: "x/y" }),
    round("r4", { ref: "PR-8" }),
    { ...round("r5"), event: "self-review" },
    round("r6", { repo: null }),
  );
  assert.deepEqual(
    result.rows.map((row) => row.run_id),
    ["r1", "r2"],
  );
});

void test("a later row of the same run replaces it in place; rows without a run key by position", () => {
  const result = rows(
    {},
    round("r1", { result: "findings" }),
    round("r2"),
    round("r1", { result: "clean" }),
    round(""),
    round(""),
  );
  assert.deepEqual(
    result.rows.map((row) => [row.run_id, row.result]),
    [
      ["r1", "clean"],
      ["r2", undefined],
      ["", undefined],
      ["", undefined],
    ],
  );
});

void test("peers are the rounds under the same cap key, keyed by ref and run, first place kept", () => {
  const result = rows(
    {},
    round("r1"),
    round("r2", { ref: "github.com/o/r#7" }),
    round("r1", { ref: "pr-07", result: "clean" }),
    round("r2", { ref: "github.com/o/r#7", result: "clean" }),
    round("r3", { ref: "PR-8" }),
    round("r4", { ref: "PR-7", repo: "x/y" }),
  );
  assert.deepEqual(
    result.peers.map(([ref, run, row]) => [ref, run, row.result]),
    [
      ["PR-7", "r1", undefined],
      ["github.com/o/r#7", "r2", "clean"],
      ["pr-07", "r1", "clean"],
    ],
  );
  assert.deepEqual(rows({ candidate: undefined }, round("r1")).peers, []);
});

void test("a legacy decoded run spelling maps onto its exact key (historical)", () => {
  const result = rows({}, round("a%2Fb", { exact_run: true }), round("a/b"));
  assert.deepEqual(
    result.rows.map((row) => row.run_id),
    ["a%2Fb"],
  );
});

void test("remember_round: a malformed range-diff round is invalid; validate checks every round", () => {
  const ranged = round("r1", { scope: "range-diff", base: A, head: B, old_base: A, old_head: C });
  const malformed = reviewRows(entries(ranged), INPUT);
  assert.deepEqual(malformed, {
    kind: "invalid",
    message: "repair the malformed review round in the review ledger",
  });
  const plain = round("r1", { base: A, head: B });
  assert.equal(reviewRows(entries(plain), INPUT).kind, "rows");
  assert.equal(reviewRows(entries(plain), { ...INPUT, validate: true }).kind, "invalid");
});

void test("attach: injected dispositions are invalid; adjudicated rounds defer", () => {
  const injected = round("r1", {
    _adjudications: [{ finding_id: "F1", adjudicated_class: "follow-up" }],
  });
  assert.deepEqual(reviewRows(entries(injected), INPUT), {
    kind: "invalid",
    message: "remove injected dispositions from the raw review ledger and rerun land-check",
  });
  assert.throws(() => reviewRows(entries(round("r1", { adjudication_ids: ["x"] })), INPUT), Defer);
  assert.equal(reviewRows(entries(round("r1", { adjudication_ids: [] })), INPUT).kind, "rows");
  const other = round("r1", { ref: "PR-8", adjudication_ids: ["x"] });
  assert.equal(reviewRows(entries(other), INPUT).kind, "rows");
});

void test("the identity hook decides admission per reader; a non-canonical round defers", () => {
  const readers: string[] = [];
  const result = rows(
    { shadowMatch: (row, _admitted, reader) => (readers.push(reader), row.run_id === "r3") },
    round("r1"),
    round("r3", { repo: "x/y", ref: null }),
  );
  assert.deepEqual(
    result.rows.map((row) => row.run_id),
    ["r3"],
  );
  assert.deepEqual(
    result.peers.map(([ref, run]) => [ref, run]),
    [[null, "r3"]],
  );
  assert.deepEqual(readers, ["review-round", "peers", "review-round", "peers"]);
  assert.throws(() => reviewRows(entries(round("r1", { max_rounds: true })), INPUT), Defer);
  // The hook may admit any round, so each one it sees is canonical: Python only skips this one.
  assert.throws(() => reviewRows(entries(round("r6", { repo: 5 })), INPUT), Defer);
});

void test("a blank candidate ref collects peers with a missing cap key only", () => {
  const given = [round("r1"), round("r2", { ref: " " }), round("r3", { ref: null })];
  const result = rows({ ref: " " }, ...given);
  assert.deepEqual(
    result.rows.map((row) => row.run_id),
    ["r2"],
  );
  assert.deepEqual(
    result.peers.map(([, run]) => run),
    ["r2", "r3"],
  );
  assert.deepEqual(rows({ ref: " ", candidate: "" }, ...given).peers, []);
});
