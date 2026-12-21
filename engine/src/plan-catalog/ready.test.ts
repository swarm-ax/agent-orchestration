import assert from "node:assert/strict";
import { test } from "node:test";

import { parseTable } from "./boundary.ts";
import { emptyItem, nextClock } from "./entry.ts";
import type { PlanState } from "./entry.ts";
import { blankIndentedHeadings } from "./queries.ts";
import { readyItems } from "./ready.ts";
import { parseStatePrefixes, stateKind } from "./states.ts";

const clock = nextClock("test", 10);
const defaults = parseStatePrefixes(undefined);

type Row = { state?: string; after?: string; owner?: string };

function plan(rows: Record<string, Row>): { state: PlanState; order: string[] } {
  const state: PlanState = {};
  for (const [id, row] of Object.entries(rows)) {
    const values = {
      item: id.toUpperCase(),
      state: row.state ?? "pending",
      needsOwner: row.owner ?? "no",
      after: row.after ?? "",
    };
    state[id] = {
      ...emptyItem(),
      fields: Object.fromEntries(Object.entries(values).map(([k, value]) => [k, { value, clock }])),
    };
  }
  return { state, order: Object.keys(rows) };
}

function ready(rows: Record<string, Row>, prefixes = defaults): [string, number][] {
  const { state, order } = plan(rows);
  return readyItems(state, order, prefixes).map((row) => [row.id, row.height]);
}

void test("foldState matches Python casefold plus whitespace folding", () => {
  const cases: [string, string][] = [
    ["Straße", "strasse"],
    ["\u1e9e", "ss"],
    ["\u017f", "s"],
    ["ΟΔΟΣ", "οδοσ"],
    ["Οδος", "οδοσ"],
    ["\u{10400}", "\u{10428}"],
    ["\u0131", "\u0131"],
    ["\u13f8", "\u13f0"],
    ["\u0130", "i\u0307"],
    ["archive \u00a0\t final ", "archive final"],
  ];
  const fold = (input: string) => parseStatePrefixes(JSON.stringify({ done: [input] })).done?.[0];
  for (const [input, expected] of cases) assert.equal(fold(input), expected, input);
  assert.equal(fold("archive  final"), fold("ARCHIVE final"));
});

void test("stateKind uses Python's defaults, prefix boundaries, and dropped", () => {
  assert.deepEqual(defaults.done, [
    "done",
    "closed",
    "complete",
    "completed",
    "landed",
    "merged",
    "cancelled",
    "canceled",
    "aborted",
  ]);
  for (const state of ["hecho", "finished", "donex", ""]) {
    assert.equal(stateKind(state, defaults), undefined, state);
  }
  const kinds: [string, string][] = [
    ["Done", "done"],
    ["done: merged", "done"],
    ["done_x", "done"],
    ["dropped", "done"],
    ["In  Progress (2/3)", "in-progress"],
    ["not started", "pending"],
    ["failed", "blocked"],
  ];
  for (const [state, kind] of kinds) assert.equal(stateKind(state, defaults), kind, state);
  const custom = parseStatePrefixes(
    JSON.stringify({
      data: { state_prefixes: { done: ["archived", "Released  Final"], blocked: ["Straße"] } },
    }),
  );
  assert.equal(stateKind("RELEASED final", custom), "done");
  assert.equal(stateKind("STRASSE", custom), "blocked");
  assert.equal(stateKind("done", custom), undefined);
  assert.equal(stateKind("pending", custom), "pending");
  const tie = parseStatePrefixes('{"done":["same"],"pending":["same"]}');
  assert.equal(stateKind("same", tie), "pending");
  assert.deepEqual(parseStatePrefixes('{"state_prefixes_folded":{"done":["ß"]}}').done, ["ss"]);
  for (const bad of ["{", '{"done":"x"}', "[]", '{"data":{"state_prefixes":{"done":[1]}}}']) {
    assert.throws(() => parseStatePrefixes(bad), RangeError, bad);
  }
});

void test("readyItems orders by longest downstream chain, then plan order, without recursion", () => {
  const depth = 1500;
  const rows: Record<string, Row> = { z: {}, y: {} };
  for (let i = 0; i < depth; i += 1) {
    rows[`c${i}`] = { state: i === 0 ? "done" : "pending", after: i === 0 ? "" : `c${i - 1}` };
  }
  assert.deepEqual(ready(rows), [
    ["c1", depth - 2],
    ["z", 0],
    ["y", 0],
  ]);
  assert.deepEqual(
    ready({
      top: { state: "done" },
      left: { after: "top" },
      right: { after: "top" },
      mid: { after: "right" },
      join: { after: "left, mid" },
      lone: {},
    }),
    [
      ["right", 2],
      ["left", 1],
      ["lone", 0],
    ],
  );
});

void test("readyItems survives cycles and keeps upstream heights", () => {
  assert.deepEqual(
    ready({
      u: {},
      a: { after: "u,b" },
      b: { after: "a" },
      k: {},
      m: { after: "k" },
      s: { after: "s" },
      d: { after: "s" },
    }),
    [
      ["k", 1],
      ["u", 0],
    ],
  );
  const loop = ready({ a: { after: "c" }, b: { after: "a" }, c: { after: "b" }, x: {} });
  assert.deepEqual(loop, [["x", 0]]);
});

void test("readyItems blocks on owner, state, and dependency problems like Python", () => {
  const rows: Record<string, Row> = {
    done: { state: "done" },
    open: { state: "pending", after: "done" },
    both: { after: "done, open" },
    dup: { after: "done,done" },
    missing: { after: "nope" },
    dash: { after: "-" },
    asked: { owner: "yes: pick one" },
    bad: { owner: "maybe" },
    wait: { state: "blocked on api" },
    odd: { state: "hecho" },
    running: { state: "running" },
    gated: { state: "needs owner" },
    dropped: { state: "dropped" },
    after_dropped: { after: "dropped" },
    unfinished: { after: "running" },
  };
  assert.deepEqual(
    ready(rows).map(([id]) => id),
    ["open", "after_dropped"],
  );
});

void test("blankIndentedHeadings keeps aux tables and indented Current state out of section bounds", () => {
  const table = [
    "| ID | Item | State | Needs owner |",
    "| --- | --- | --- | --- |",
    "| a | Row | pending | no |",
  ];
  const aux = ["| Key | Value |", "| --- | --- |", "| owner | me |", "  ## Later", ...table, ""];
  const cases = [
    ["# Plan", "## Current state", ...aux],
    ["# Plan", "## Current state", ...table, "  ## Current state", "text", ""],
    ["# Plan", "  ## Current state", "## Current state", ...table, ""],
    ["# Plan", "## Current state", "```", "  ## Later", "```", ...table, ""],
  ];
  for (const lines of cases) {
    const text = lines.join("\n");
    const parsed = parseTable(Buffer.from(blankIndentedHeadings(text), "utf8"));
    assert.deepEqual([...(parsed?.rows.keys() ?? [])], ["a"], text);
    assert.equal(blankIndentedHeadings(text).length, text.length);
  }
  const fenced = ["```", "  ## Later", "```"].join("\n");
  assert.equal(blankIndentedHeadings(fenced), fenced);
  const unblanked = ["# P", "## Current state", ...aux].join("\n");
  assert.equal(parseTable(Buffer.from(unblanked)), undefined);
});
