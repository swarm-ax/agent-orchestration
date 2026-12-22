// Differential test of the JSON reader and float repr against the Python oracle: `json.loads`,
// with and without orch_landing's `_no_dup_pairs` hook, and `repr(float)`. The corpus is the
// recorded gh output plus generated JSON text, mutated so most cases fail somewhere.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import fc from "fast-check";

import { pythonRegex } from "../../../parity/regex.ts";
import { Defer } from "../../review/report-text.ts";
import { DupKeyError, floatRepr, JsonDecodeError, PyFloat, pyJsonLoads } from "./entry.ts";
import type { PyJson } from "./entry.ts";

const root = resolve(fileURLToPath(new URL("../../../../../", import.meta.url)));
const reference = String.raw`
import json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
landing = orch._sibling_module("orch_landing")

def enc(v):
    if v is None: return ["n"]
    if v is True or v is False: return ["b", v]
    if isinstance(v, int): return ["i", str(v)]
    if isinstance(v, float): return ["f", repr(v)]
    if isinstance(v, str): return ["s", v]
    if isinstance(v, list): return ["l", [enc(x) for x in v]]
    if isinstance(v, dict): return ["d", [[k, enc(x)] for k, x in v.items()]]
    return ["?", type(v).__name__]

def run(op):
    try:
        if op[0] == "loads":
            hook = landing._no_dup_pairs if op[2] else None
            return ["ok", enc(json.loads(op[1], object_pairs_hook=hook))]
        return ["ok", repr(float(op[1]))]
    except Exception as exc:
        return ["raise", type(exc).__name__]

print(json.dumps([run(op) for op in json.load(sys.stdin)]))
`;

type Op = readonly ["loads", string, boolean] | readonly ["repr", string];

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

function encode(value: PyJson): unknown {
  if (value === null) return ["n"];
  if (typeof value === "boolean") return ["b", value];
  if (typeof value === "number") return ["i", String(value)];
  if (typeof value === "string") return ["s", value];
  if (value instanceof PyFloat) return ["f", String(value)];
  if (Array.isArray(value)) return ["l", value.map(encode)];
  return ["d", Object.entries(value).map(([key, item]) => [key, encode(item)])];
}

function local(op: Op): unknown {
  try {
    if (op[0] === "repr") return ["ok", floatRepr(Number(op[1]))];
    return ["ok", encode(pyJsonLoads(op[1], op[2]))];
  } catch (error) {
    if (error instanceof Defer) return ["defer"];
    if (error instanceof DupKeyError) return ["raise", "_DupKeyError"];
    if (error instanceof JsonDecodeError) return ["raise", "JSONDecodeError"];
    return ["crash", String(error)];
  }
}

const INDEX_KEY = pythonRegex(String.raw`^(?:0|[1-9][0-9]{0,8})\Z`);
/** Dict entries sorted only when a key is an array index, the one order JS objects change. */
function canon(value: unknown): string {
  if (!Array.isArray(value)) return JSON.stringify(value);
  if (value[0] === "d" && Array.isArray(value[1])) {
    const entries = (value[1] as [string, unknown][]).map(
      ([key, item]) => [key, canon(item)] as const,
    );
    if (entries.some(([key]) => INDEX_KEY.test(key)))
      entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `["d",[${entries.map(([key, item]) => `[${JSON.stringify(key)},${item}]`).join(",")}]]`;
  }
  return `[${value.map(canon).join(",")}]`;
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
const RAW = ["a", "Z", "0", " ", "é", "日", "\u{1f600}", "\u2028", "\x7f", "'", "{", "]", ":"];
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
// Integers past 2**53 defer; keep them rare so the deferral share stays low.
const BIG = ["9007199254740993", "123456789012345678901234567890"];
const WORDS = ["true", "false", "null", "NaN", "Infinity", "-Infinity"];
const KEYS = ["a", "b", "data", "errors", "message", "head", "__proto__", "0", "12", "é", ""];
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
  if (roll < 0.86) return gen.next() < 0.03 ? gen.pick(BIG) : gen.pick(NUMBERS);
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
  return ["loads", gen.next() < 0.3 ? mutate(gen, text) : text, gen.next() < 0.6];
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
  const generated = fc.sample(fc.integer(), { numRuns: 3600, seed: 617_61 }).map(jsonOps);
  const doubles = fc.sample(
    fc.oneof(
      fc.double(),
      fc.integer({ min: -1e6, max: 1e6 }),
      fc.integer().map((n) => n / 1000),
    ),
    { numRuns: 1000, seed: 617_62 },
  );
  const ops: Op[] = [
    ...recorded,
    ...[195, 200, 201, 205].flatMap(nested),
    ...generated,
    ...doubles.map((value): Op => ["repr", String(value)]),
  ];
  const expected = python(ops);
  let deferred = 0;
  for (const [index, op] of ops.entries()) {
    const want = expected[index];
    const actual = local(op);
    if (canon(actual) === '["defer"]') {
      deferred++;
      assert.ok(
        op[0] === "loads" && (BIG_INT.test(op[1]) || nesting(op[1]) > 200),
        JSON.stringify(op),
      );
      continue;
    }
    assert.equal(canon(actual), canon(want), JSON.stringify(op));
  }
  for (const [index] of recorded.entries())
    assert.notEqual(canon(local(recorded[index] as Op)), '["defer"]');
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
  assert.ok(generated.filter((op) => canon(local(op)).startsWith('["ok"')).length > 1000);
});
