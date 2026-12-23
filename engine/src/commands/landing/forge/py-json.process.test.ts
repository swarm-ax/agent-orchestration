// Differential test of the JSON reader, float repr and exception hierarchy against the Python
// oracle: `json.loads`, with and without orch_landing's `_no_dup_pairs` hook, `repr(float)` and
// `issubclass`. The corpus is the recorded gh output, a table of object keys JS objects treat
// specially, and generated JSON text, mutated so most cases fail somewhere. Dict entries compare
// in order: Python keeps first appearance order and so must the port.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import fc from "fast-check";

import { pythonRegex } from "../../../parity/regex.ts";
import { Defer } from "../../review/report-text.ts";
import {
  CalledProcessError,
  DupKeyError,
  FailedRequiredChecks,
  floatRepr,
  GraphQLRejection,
  isDict,
  JsonDecodeError,
  LandingRetry,
  PendingRequiredChecks,
  PyFloat,
  PyInt,
  pyJsonLoads,
  PyKeyError,
  PyOSError,
  PyTypeError,
  PyUnicodeError,
  PyValueError,
  QueueOutcomeUnknown,
  SubprocessError,
  TimeoutExpired,
  UnknownRequiredChecks,
} from "./entry.ts";
import type { PyJson } from "./entry.ts";

const root = resolve(fileURLToPath(new URL("../../../../../", import.meta.url)));
const reference = String.raw`
import json, subprocess, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
landing = orch._sibling_module("orch_landing")

def cps(s):
    points = [ord(c) for c in s]
    return points if any(0xD800 <= p <= 0xDFFF for p in points) else []

def enc(v):
    if v is None: return ["n"]
    if v is True or v is False: return ["b", v]
    if isinstance(v, int): return ["i", str(v)]
    if isinstance(v, float): return ["f", repr(v)]
    if isinstance(v, str): return ["s", v, cps(v)]
    if isinstance(v, list): return ["l", [enc(x) for x in v]]
    if isinstance(v, dict): return ["d", [[k, cps(k), enc(x)] for k, x in v.items()]]
    return ["?", type(v).__name__]

CLASSES = {
    "Error": Exception, "PyValueError": ValueError, "JsonDecodeError": json.JSONDecodeError,
    "PyUnicodeError": UnicodeError, "DupKeyError": landing._DupKeyError,
    "LandingRetry": landing.LandingRetry, "QueueOutcomeUnknown": landing.QueueOutcomeUnknown,
    "GraphQLRejection": landing._GraphQLRejection,
    "UnknownRequiredChecks": landing.UnknownRequiredChecks,
    "PendingRequiredChecks": landing.PendingRequiredChecks,
    "FailedRequiredChecks": landing.FailedRequiredChecks,
    "SubprocessError": subprocess.SubprocessError,
    "CalledProcessError": subprocess.CalledProcessError,
    "TimeoutExpired": subprocess.TimeoutExpired, "PyOSError": OSError, "PyKeyError": KeyError,
    "PyTypeError": TypeError,
}

def run(op):
    try:
        if op[0] == "classes":
            return ["ok", [[a, b] for a in CLASSES for b in CLASSES
                           if issubclass(CLASSES[a], CLASSES[b])]]
        if op[0] == "loads":
            hook = landing._no_dup_pairs if op[2] else None
            return ["ok", enc(json.loads(op[1], object_pairs_hook=hook))]
        return ["ok", repr(float(op[1]))]
    except Exception as exc:
        return ["raise", type(exc).__name__]

print(json.dumps([run(op) for op in json.load(sys.stdin)]))
`;

/** A `loads` op's last field asks the port for an exact read; Python's ints are always exact. */
type Op =
  | readonly ["loads", string, boolean, boolean?]
  | readonly ["repr", string]
  | readonly ["classes"];

type ErrorClass = abstract new (...args: never[]) => Error;
/** The port's classes, named like the oracle's CLASSES table; `Error` stands for `Exception`. */
const CLASSES: [string, ErrorClass][] = Object.entries({
  Error,
  PyValueError,
  JsonDecodeError,
  PyUnicodeError,
  DupKeyError,
  LandingRetry,
  QueueOutcomeUnknown,
  GraphQLRejection,
  UnknownRequiredChecks,
  PendingRequiredChecks,
  FailedRequiredChecks,
  SubprocessError,
  CalledProcessError,
  TimeoutExpired,
  PyOSError,
  PyKeyError,
  PyTypeError,
});

/** Every `[child, base]` pair `issubclass` accepts, in the oracle's order. */
const subclassPairs = () =>
  CLASSES.flatMap(([child, low]) =>
    CLASSES.filter(([, high]) => low === high || low.prototype instanceof high).map(([base]) => [
      child,
      base,
    ]),
  );

function python(ops: readonly Op[]): unknown[] {
  const result = spawnSync("python3", ["-c", reference], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", AO_NO_DAEMON: "1", PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify(ops),
    maxBuffer: 256 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as unknown[];
}

/**
 * Every code point of a string that holds a lone surrogate, else none: JSON output joins an
 * adjacent high and low surrogate, so the text alone cannot show whether Python kept them apart.
 */
function points(text: string): number[] {
  const all: number[] = [];
  for (const char of text) all.push(char.codePointAt(0) ?? 0);
  return all.some((point) => point >= 0xd800 && point <= 0xdfff) ? all : [];
}

function encode(value: PyJson): unknown {
  if (value === null) return ["n"];
  if (typeof value === "boolean") return ["b", value];
  if (typeof value === "number") return ["i", String(value)];
  if (typeof value === "string") return ["s", value, points(value)];
  if (value instanceof PyFloat) return ["f", String(value)];
  if (value instanceof PyInt) return ["i", String(value)];
  if (Array.isArray(value)) return ["l", value.map(encode)];
  if (!isDict(value)) return ["?", typeof value];
  return ["d", [...value.entries()].map(([key, item]) => [key, points(key), encode(item)])];
}

function local(op: Op): unknown {
  try {
    if (op[0] === "classes") return ["ok", subclassPairs()];
    if (op[0] === "repr") return ["ok", floatRepr(Number(op[1]))];
    return ["ok", encode(pyJsonLoads(op[1], op[2], op[3] === true))];
  } catch (error) {
    if (error instanceof Defer) return ["defer", error.message];
    if (error instanceof DupKeyError) return ["raise", "_DupKeyError"];
    if (error instanceof JsonDecodeError) return ["raise", "JSONDecodeError"];
    return ["crash", String(error)];
  }
}

/** Whether an oracle result holds a dict whose key order a plain JS object would change. */
function reordered(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  if (value[0] === "d" && Array.isArray(value[1])) {
    const pairs = value[1] as [string, unknown, unknown][];
    const keys = pairs.map(([key]) => key);
    const object = Object.fromEntries(keys.map((key) => [key, 0]));
    return (
      Object.keys(object).join("\0") !== keys.join("\0") ||
      pairs.some(([, , item]) => reordered(item))
    );
  }
  return value.some(reordered);
}

/** A small seeded generator for JSON text; fast-check supplies the seeds. */
function generator(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  return { next, pick };
}

const SPACES = ["", "", "", " ", "\n", "\t", "\r\n", "  "];
// Lone surrogates stand for strings built in memory; text decoded from bytes never has one.
const RAW = [
  "a",
  "Z",
  "0",
  " ",
  "é",
  "e\u0301",
  "日",
  "\u{1f600}",
  "\ud83d",
  "\ude00",
  "\u2028",
  "\x7f",
  "'",
  "{",
  "]",
  ":",
];
const ESCAPED = [
  String.raw`\n`,
  String.raw`\t`,
  String.raw`\/`,
  String.raw`\\`,
  String.raw`\"`,
  String.raw`\b`,
  String.raw`\f`,
  String.raw`\r`,
  String.raw`\u00e9`,
  String.raw`\u00E9`,
  String.raw`\ud83d\ude00`,
  String.raw`\ud800`,
  String.raw`\udc00`,
  String.raw`\u0000`,
];
const NUMBERS = [
  "0",
  "-0",
  "7",
  "-42",
  "1525",
  "5591194",
  "1.5",
  "-0.0",
  "0.1",
  "1e5",
  "1E-5",
  "2.5e+3",
  "1e400",
  "-1e-400",
  "9007199254740991",
];
// Integers past 2**53: a plain read defers on them, an exact read up to 640 digits.
const BIG = [
  "9007199254740993",
  "123456789012345678901234567890",
  "-9007199254740993",
  "9007199254740992",
  "9".repeat(640),
  "-" + "1".repeat(641),
];
const WORDS = ["true", "false", "null", "NaN", "Infinity", "-Infinity"];
const KEYS = [
  "a",
  "b",
  "data",
  "errors",
  "message",
  "head",
  "__proto__",
  "constructor",
  "toString",
  "0",
  "9",
  "12",
  "4294967294",
  "4294967295",
  "-0",
  "01",
  "é",
  "",
];
/** Keys JS objects order, inherit or treat specially; Python's dict keeps them all as data. */
const KEY_TEXTS = [
  '{"z": 1, "2": 2, "z": 3}',
  '{"z": 1, "2": 2}',
  '{"b": 1, "4294967294": 2, "4294967295": 3, "a": 4}',
  '{"4294967295": 1, "4294967294": 2, "1": 3, "0": 4}',
  '{"-0": 1, "01": 2, "1.0": 3, "0": 4, "": 5}',
  '{"constructor": 1, "toString": 2, "hasOwnProperty": 3, "valueOf": 4, "__proto__": {"x": 1}}',
  '{"x": 0, "__proto__": 7, "x": 1, "9": 2}',
  '{"é": 1, "e\\u0301": 2}',
  '{"\\u00e9": 1, "e\u0301": 2}',
];
const JUNK = [",", "]", "}", "'", "x", "\x00", "\n", ":", '"', "\\", "\ufeff", "\f", "\v", "-"];

type Gen = ReturnType<typeof generator>;

function stringText(gen: Gen): string {
  let body = "";
  const length = Math.floor(gen.next() * 6);
  for (let at = 0; at < length; at++) body += gen.next() < 0.6 ? gen.pick(RAW) : gen.pick(ESCAPED);
  return `"${body}"`;
}

function valueText(gen: Gen, depth: number): string {
  const space = () => gen.pick(SPACES);
  const roll = gen.next();
  const count = Math.floor(gen.next() * 4);
  if (depth < 4 && roll < 0.2) {
    const items = Array.from(
      { length: count },
      () => space() + valueText(gen, depth + 1) + space(),
    );
    return `[${items.join(",") || space()}]`;
  }
  if (depth < 4 && roll < 0.42) {
    const keys: string[] = [];
    const pairs = Array.from({ length: count }, () => {
      const key =
        keys.length > 0 && gen.next() < 0.25
          ? gen.pick(keys)
          : gen.next() < 0.7
            ? JSON.stringify(gen.pick(KEYS))
            : stringText(gen);
      keys.push(key);
      return `${space()}${key}${space()}:${space()}${valueText(gen, depth + 1)}${space()}`;
    });
    return `{${pairs.join(",") || space()}}`;
  }
  if (roll < 0.62) return stringText(gen);
  if (roll < 0.86) return gen.next() < 0.04 ? gen.pick(BIG) : gen.pick(NUMBERS);
  return gen.pick(WORDS);
}

function mutate(gen: Gen, text: string): string {
  const at = Math.floor(gen.next() * (text.length + 1));
  switch (Math.floor(gen.next() * 5)) {
    case 0:
      return text.slice(0, at) + gen.pick(JUNK) + text.slice(at);
    case 1:
      return text.slice(0, at) + text.slice(at + 1);
    case 2:
      return text.slice(0, at);
    case 3:
      return gen.pick(["\ufeff", " \ufeff", "\u2028", " "]) + text;
    default:
      return text + gen.pick([" 1", "x", ",", "\n", " \t"]);
  }
}

function jsonOps(seed: number): Op {
  const gen = generator(seed);
  const text = gen.pick(SPACES) + valueText(gen, 0) + gen.pick(SPACES);
  return ["loads", gen.next() < 0.3 ? mutate(gen, text) : text, gen.next() < 0.6, gen.next() < 0.5];
}

// Literal and escaped surrogate halves, pairs and a plain char, so adjacent halves are common.
const HALVES = [
  "\ud83d",
  "\ude00",
  String.raw`\ud83d`,
  String.raw`\ude00`,
  String.raw`\ud83d\ude00`,
  "\u{1f600}",
  "x",
];

/** A string or key of three halves: the splits Python keeps apart and their neighbours. */
function halvesOps(seed: number): Op {
  const gen = generator(seed);
  const body = `"${gen.pick(HALVES)}${gen.pick(HALVES)}${gen.pick(HALVES)}"`;
  return ["loads", gen.next() < 0.5 ? body : `{${body}: [${body}]}`, gen.next() < 0.5];
}

/** Containers open at once, outside strings: the depth the reader defers past. */
function nesting(text: string): number {
  let open = 0;
  let deepest = 0;
  let quoted = false;
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (quoted && char === "\\") at++;
    else if (char === '"') quoted = !quoted;
    else if (!quoted && (char === "[" || char === "{")) deepest = Math.max(deepest, ++open);
    else if (!quoted && (char === "]" || char === "}")) open--;
  }
  return deepest;
}

const BIG_INT = pythonRegex("[0-9]{16}");
// Past PYTHONINTMAXSTRDIGITS's lowest setting, so even an exact read defers.
const LONG_INT = pythonRegex("[0-9]{641}");
const EXACT_BIG = pythonRegex(String.raw`\["i", ?"-?[0-9]{16,}"\]`);
const SPLIT_REASON = "a surrogate pair split between a literal and an escape";
const isHigh = (point: number) => point >= 0xd800 && point <= 0xdbff;
const isLow = (point: number) => point >= 0xdc00 && point <= 0xdfff;
const lone = (text: string) => points(text).some((point) => isHigh(point) || isLow(point));

const isDefer = (result: unknown): result is [string, string] =>
  Array.isArray(result) && result[0] === "defer";

const splitIn = (all: readonly number[]) =>
  all.some((point, index) => isHigh(point) && isLow(all[index + 1] ?? 0));

/** Whether an oracle result holds a string or key with a high surrogate code point before a low. */
function splitPair(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  if (value[0] === "s") return splitIn(value[2] as number[]);
  if (value[0] === "d")
    return (value[1] as [string, number[], unknown][]).some(
      ([, key, item]) => splitIn(key) || splitPair(item),
    );
  return value[0] === "l" && (value[1] as unknown[]).some(splitPair);
}

/** A defer is allowed on a big int, deep nesting, or a split pair the oracle keeps apart. */
function deferAllowed(text: string, reason: string, want: unknown, exact: boolean): boolean {
  if (reason !== SPLIT_REASON)
    return (exact ? LONG_INT : BIG_INT).test(text) || nesting(text) > 200;
  const answer = want as [string, unknown];
  return lone(text) && (answer[0] !== "ok" || splitPair(answer[1]));
}
const nested = (count: number): Op[] => [
  ["loads", "[".repeat(count) + "]".repeat(count), true],
  ["loads", '{"a":'.repeat(count) + "1" + "}".repeat(count), false],
];

void test("the JSON reader and float repr match the Python oracle", () => {
  const calls = (
    JSON.parse(readFileSync(new URL("fixtures/gh-recorded.json", import.meta.url), "utf8")) as {
      calls: { stdout: string; stderr: string }[];
    }
  ).calls;
  const recorded = calls.flatMap(({ stdout, stderr }): Op[] =>
    [stdout, stderr].flatMap((text): Op[] => [
      ["loads", text, true],
      ["loads", text, false],
    ]),
  );
  const generated = [
    ...fc.sample(fc.integer(), { numRuns: 3600, seed: 617_61 }).map(jsonOps),
    ...fc.sample(fc.integer(), { numRuns: 480, seed: 617_63 }).map(halvesOps),
  ];
  const doubles = fc.sample(
    fc.oneof(
      fc.double(),
      fc.integer({ min: -1e6, max: 1e6 }),
      fc.integer().map((n) => n / 1000),
    ),
    { numRuns: 1000, seed: 617_62 },
  );
  const keyed = KEY_TEXTS.flatMap((text): Op[] => [
    ["loads", text, true],
    ["loads", text, false],
  ]);
  const ops: Op[] = [
    ["classes"],
    ...keyed,
    ...recorded,
    ...[195, 200, 201, 205].flatMap(nested),
    ...generated,
    ...doubles.map((value): Op => ["repr", String(value)]),
  ];
  const expected = python(ops);
  let deferred = 0;
  for (const [index, op] of ops.entries()) {
    const want = expected[index];
    const result = local(op);
    const actual = JSON.stringify(result);
    if (isDefer(result)) {
      deferred++;
      assert.ok(
        op[0] === "loads" && deferAllowed(op[1], result[1], want, op[3] === true),
        JSON.stringify(op),
      );
      continue;
    }
    assert.equal(actual, JSON.stringify(want), JSON.stringify(op));
  }
  for (const op of [...keyed, ...recorded]) assert.ok(!isDefer(local(op)), JSON.stringify(op));
  // Exact reads reach ints past 2**53 and match Python's.
  const exactBig = ops.filter(
    (op, index) =>
      op[0] === "loads" &&
      op[3] === true &&
      !isDefer(local(op)) &&
      EXACT_BIG.test(JSON.stringify(expected[index])),
  );
  assert.ok(exactBig.length > 30, `${exactBig.length} exact reads of an int past 2**53`);
  assert.ok(deferred < ops.length * 0.05, `${deferred} of ${ops.length} deferred`);
  const oracle = JSON.stringify(expected);
  for (const text of [
    '"_DupKeyError"',
    '"JSONDecodeError"',
    '["f","nan"]',
    '["f","inf"]',
    '"\\ud800"',
  ])
    assert.ok(oracle.includes(text), text);
  assert.ok(generated.filter((op) => JSON.stringify(local(op)).startsWith('["ok"')).length > 1000);
  // The corpus reaches the order a plain object would change, so the comparison above covers it.
  const fromGenerator = new Set<Op>(generated);
  const moved = ops.filter((op, index) => fromGenerator.has(op) && reordered(expected[index]));
  assert.ok(moved.length > 50, `${moved.length} generated dicts a plain object would reorder`);
  assert.ok((expected[0] as [string, unknown[]])[1].length > 30);
  // The oracle keeps a split pair apart, and the reader defers on each one it reaches.
  const split = ops.filter(
    (op, index) => fromGenerator.has(op) && splitPair((expected[index] as [string, unknown])[1]),
  );
  assert.ok(split.length > 30, `${split.length} generated strings keep a split pair apart`);
  for (const op of split) assert.ok(isDefer(local(op)), JSON.stringify(op));
});
