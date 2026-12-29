// Random review ledgers, read by the port and by `JsonlStore.iter_entries` / `_review_rows` inside
// `ledger_snapshot`. A clean ledger (canonical rows, blank and malformed lines, BOMs, escapes) must
// never defer and must answer as Python does; a tricky one (floats, string or bool counts, repeated
// or integer-like keys, deep nesting, big integers, carriage returns, adjudicated rounds) must answer
// as Python does or defer.
import assert from "node:assert/strict";
import { test } from "node:test";

import { BAD_UTF8, BASE, DEFER, ledger, local, python } from "./ledger-harness.process.test.ts";
import type { Layout, Op } from "./ledger-harness.process.test.ts";

/** mulberry32: the same ledgers on every run. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

type Draw = () => number;
const ABSENT = Symbol("absent");
const pick = <T>(draw: Draw, values: readonly T[]): T =>
  values[Math.floor(draw() * values.length)] as T;
const chance = (draw: Draw, odds: number) => draw() < odds;
const times = <T>(draw: Draw, most: number, make: () => T): T[] =>
  Array.from({ length: Math.floor(draw() * (most + 1)) }, make);

const SHA = ["a".repeat(40), "b".repeat(40), "0123456789abcdef0123456789abcdef01234567", "abc"];
const TEXT = ["", "x", "é€😀", 'quote " and \\ slash', "line\u2028sep", "review-round", " PR-7 "];
const REFS = [
  "PR-7",
  "pr-7",
  "PR-07",
  "github.com/o/r#7",
  "PR-8",
  " PR-7 ",
  "https://github.com/o/r/pull/7",
];
const FIELDS: Record<string, (draw: Draw, ref: string) => unknown> = {
  repo: (draw) =>
    pick(draw, ["o/r", "o/r", "o/r", "x/old", "old", "other/r", "o/r2", "O/R", null, ABSENT]),
  ref: (draw, ref) => pick(draw, [...Array<string>(8).fill(ref), ...REFS, null, ABSENT]),
  run_id: (draw) => pick(draw, ["r1", "r2", "r9", "a/b", "a%2Fb", "", null, ABSENT]),
  result: (draw) => pick(draw, ["clean", "findings", "blocked", "rejected", ABSENT]),
  provider: (draw) => pick(draw, ["codex", "claude", ABSENT]),
  model: (draw) => pick(draw, ["m-1", "m-2", ABSENT]),
  lineage_depth: (draw) => pick(draw, [0, 1, 2, ABSENT]),
  charge_v1: (draw) => pick(draw, [0, 1, -1, ABSENT, ABSENT]),
  max_rounds: (draw) => pick(draw, [3, 5, ABSENT, ABSENT]),
  _cap_round: (draw) => pick(draw, [1, 2, ABSENT, ABSENT]),
  ts: (draw) => pick(draw, ["2026-12-01T00:00:00+00:00", "2026-12-02T10:00:00Z", ABSENT]),
  note: (draw) => pick(draw, [...TEXT, ABSENT, ABSENT]),
  items: (draw) =>
    chance(draw, 0.3)
      ? times(draw, 3, () => ({
          finding_id: pick(draw, ["F1", "F2", "F3"]),
          original_class: pick(draw, ["blocking", "minor"]),
          original_reach: pick(draw, ["local", "wide"]),
        }))
      : ABSENT,
  unexecuted: (draw) =>
    chance(draw, 0.1) ? times(draw, 2, () => pick(draw, ["F1", "F2"])) : ABSENT,
  finding_classes: (draw) =>
    chance(draw, 0.2) ? { blocking: pick(draw, [0, 1]), minor: 2 } : ABSENT,
  _adjudications: (draw) =>
    chance(draw, 0.02) ? [{ finding_id: "F1", adjudicated_class: "minor" }] : ABSENT,
};

const [S1, S2, S3, S4] = ["1", "2", "3", "4"].map((digit) => digit.repeat(40)) as [
  string,
  string,
  string,
  string,
];
type Shape = (draw: Draw) => Record<string, unknown>;
/** The commit fields of a round: none, a recorded review, or a range-diff. */
const SHAPES: readonly Shape[] = [
  () => ({}),
  (draw) => ({
    base: S1,
    head: S2,
    dirty: chance(draw, 0.5),
    ...(chance(draw, 0.3) ? { delta_from: S3 } : {}),
  }),
  (draw) => ({
    scope: pick(draw, ["range-diff", "merge-resolution"]),
    base: S3,
    head: S4,
    old_base: S1,
    old_head: S2,
    dirty: chance(draw, 0.5),
    ...(chance(draw, 0.3) ? { delta_from: S1 } : {}),
  }),
];
/** Loose commit fields, mostly not a recorded shape. */
const LOOSE: Shape = (draw) => ({
  base: pick(draw, [...SHA, ABSENT]),
  head: pick(draw, [...SHA, ABSENT]),
  old_base: pick(draw, [...SHA, ABSENT, ABSENT]),
  old_head: pick(draw, [...SHA, ABSENT, ABSENT]),
  delta_from: pick(draw, [...SHA, ABSENT, ABSENT]),
  dirty: pick(draw, [true, false, ABSENT]),
  scope: pick(draw, ["full", "range-diff", ABSENT]),
});

function shuffled<T>(draw: Draw, values: readonly T[]): T[] {
  const out = [...values];
  for (let index = out.length - 1; index > 0; index--) {
    const other = Math.floor(draw() * (index + 1));
    [out[index], out[other]] = [out[other] as T, out[index] as T];
  }
  return out;
}

const hex = (char: string, unit: number) => char.charCodeAt(unit).toString(16).padStart(4, "0");
/** `ensure_ascii` style: some characters written as `\uXXXX` escapes. */
const escaped = (draw: Draw, line: string) =>
  chance(draw, 0.2)
    ? Array.from(line, (char) =>
        char.charCodeAt(0) > 126 || (char === "-" && chance(draw, 0.3))
          ? Array.from({ length: char.length }, (_, unit) => `\\u${hex(char, unit)}`).join("")
          : char,
      ).join("")
    : line;

function cleanRow(draw: Draw, ref: string): string {
  const event = pick(draw, [
    "review-round",
    "review-round",
    "review-round",
    "self-review",
    "self-review",
    "select",
    "complete",
  ]);
  const row: Record<string, unknown> = { event };
  const fields = Object.entries(FIELDS).map(([key, make]) => [key, make(draw, ref)] as const);
  const commits = Object.entries((chance(draw, 0.05) ? LOOSE : pick(draw, SHAPES))(draw));
  for (const [key, value] of shuffled(draw, [...fields, ...commits]))
    if (value !== ABSENT) row[key] = value;
  return escaped(draw, JSON.stringify(row));
}

const MALFORMED = ["", "   ", "{", "[]", "5", "nul", "\t", '"text"', "{}", '{"event":"select"'];
function cleanLine(draw: Draw, ref: string): string {
  if (chance(draw, 0.04)) return pick(draw, MALFORMED);
  if (chance(draw, 0.04)) return `\ufeff${cleanRow(draw, ref)}`;
  return cleanRow(draw, ref);
}

/** A clean row bent one way that may leave the canonical types or the reader's safe shapes. */
const add = (extra: string) => (line: string) =>
  line.endsWith("}") ? `${line.slice(0, -1)},${extra}}` : line;
const BENDS: readonly ((line: string, draw: Draw) => string)[] = [
  add('"lineage_depth":1.0'),
  add('"charge_v1":1e0'),
  add('"_cap_round":true'),
  add('"max_rounds":"3"'),
  add('"cap_decision":NaN'),
  add('"note":-Infinity'),
  add('"note":1.5'),
  add('"repo":"o/r"'),
  add('"0":1'),
  add('"01":1,"__proto__":{"x":1}'),
  add('"adjudication_ids":["A1"]'),
  add('"adjudication_ids":[]'),
  add('"charge_v1":123456789012345678901'),
  add(`"deep":${"[".repeat(210)}${"]".repeat(210)}`),
  add(`"wide":[${"[],".repeat(220)}[]]`),
  add('"ref":7'),
  add('"items":[{"finding_id":"F1"}]'),
  (line) => line.replace('"event"', String.raw`"\u0065vent"`),
  (line) => `${line}\r`,
  (line, draw) => (chance(draw, 0.5) ? BAD_UTF8 : line),
];

function layout(draw: Draw, line: () => string): Layout {
  const archives = times(draw, 2, () => times(draw, 8, line));
  const active = chance(draw, 0.9) ? times(draw, 12, line) : undefined;
  return {
    archives,
    active,
    ...(chance(draw, 0.1) && active !== undefined ? { tail: line() } : {}),
  };
}

function ops(draw: Draw, path: string, ref: string, tricky: boolean): Op[] {
  const base = {
    ...BASE,
    path,
    ref,
    names: pick(draw, [["o/r"], ["o/r"], ["o/r", "other/r"], ["o/r", "other/r"], ["other/r"]]),
  };
  const rounds: Op[] = [
    base,
    { ...base, event: "self-review", candidate: null },
    { ...base, candidate: pick(draw, ["r1", "", null]), validate: true },
  ];
  return tricky ? rounds : [...rounds, { ...base, mode: "entries" }];
}

function corpus(seed: number, count: number, tricky: boolean): Op[] {
  const draw = random(seed);
  return Array.from({ length: count }, () => {
    const ref = pick(draw, [
      "PR-7",
      "PR-7",
      "pr-7",
      " ",
      "github.com/o/r#7",
      "https://github.com/o/r/pull/7",
    ]);
    const clean = () => cleanLine(draw, ref);
    const line = () => (tricky && chance(draw, 0.15) ? pick(draw, BENDS)(clean(), draw) : clean());
    return ops(draw, ledger(layout(draw, line)), ref, tricky);
  }).flat();
}

void test("clean random ledgers never defer and answer as Python does", () => {
  const all = corpus(617, 150, false);
  const want = python(all);
  all.forEach((op, index) => {
    const got = local(op);
    assert.notEqual(got, DEFER, JSON.stringify(op));
    assert.equal(got, want[index], JSON.stringify(op));
  });
  const answered = want.filter((answer) => answer.startsWith('["rows",[{')).length;
  const asked = all.filter((op) => op.mode === "rows").length;
  assert.ok(answered > asked / 4, `${answered} of ${asked} ops found rounds`);
});

void test("tricky random ledgers answer as Python does or defer", () => {
  const all = corpus(1329, 150, true);
  const want = python(all);
  let decided = 0;
  all.forEach((op, index) => {
    const got = local(op);
    if (got === DEFER) return;
    decided++;
    assert.equal(got, want[index], JSON.stringify(op));
  });
  assert.ok(decided > all.length / 2, `${decided} of ${all.length} ops decided`);
});
