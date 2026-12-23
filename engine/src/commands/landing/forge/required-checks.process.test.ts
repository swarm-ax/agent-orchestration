// Differential test of `orch_landing.adapter_required_checks` against the Python oracle: seeded
// check lists with Latin, mixed-script, emoji, unprintable and blank names, code points next to each
// range whose printability Python's Unicode version decides (printable-unstable.ts) or of each
// unprintable category, and statuses in any case or holding characters whose casefold is not ASCII
// or spans several characters. Two sweeps pin the facts the port relies on, for the Unicode tables
// of the Python that runs the test:
// - every non-ASCII code point whose `str.casefold()` is ASCII, which no status can hold;
// - `str.isprintable()` of every code point, which the port answers outside that table and defers
//   on inside it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Defer } from "../../review/report-text.ts";
import {
  adapterRequiredChecks,
  isPrintableName,
  isPrintableText,
  isUnstablePoint,
  pyJsonLoads,
  UNSTABLE,
  UNSTABLE_VERSIONS,
} from "./entry.ts";
import type { PyObject } from "./entry.ts";
import { generator } from "./gh-harness.process.test.ts";
import type { Gen } from "./gh-harness.process.test.ts";

const root = resolve(fileURLToPath(new URL("../../../../../", import.meta.url)));
const reference = String.raw`
import inspect, json, sys, unicodedata
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
landing = orch._sibling_module("orch_landing")
source = inspect.getsource(landing.adapter_required_checks)

def runs(test):
    out, start = [], None
    for cp in range(0x110001):
        if cp < 0x110000 and test(chr(cp)):
            start = cp if start is None else start
        elif start is not None:
            out.append([start, cp - 1])
            start = None
    return out

def run(op):
    try:
        return ["ok", landing.adapter_required_checks(op)]
    except Exception as exc:
        return ["raise", type(exc).__name__]

print(json.dumps({
    "unicode": unicodedata.unidata_version,
    "casefold": "status.casefold()" in source,
    "isprintable": "name.isprintable()" in source,
    "folds": [[cp, chr(cp).casefold()] for cp in range(0x80, 0x110000)
              if chr(cp).casefold().isascii()],
    "printable": runs(str.isprintable),
    "results": [run(op) for op in json.load(sys.stdin)],
}))
`;

interface Oracle {
  readonly unicode: string;
  readonly casefold: boolean;
  readonly isprintable: boolean;
  readonly folds: [number, string][];
  /** The printable code points' ranges. */
  readonly printable: [number, number][];
  readonly results: unknown[][];
}

function python(ops: readonly unknown[]): Oracle {
  const result = spawnSync("python3", ["-c", reference], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", AO_NO_DAEMON: "1", PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify(ops),
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as Oracle;
}

/** The Unicode versions the casefold sweep ran on: CI's Python 3.12 and the development host's
 * 3.14. A runner with other tables fails here until FOLDS is checked against it. */
const VERIFIED_UNICODE = ["15.0.0", "16.0.0"];
/** Every non-ASCII character whose casefold is ASCII. */
const FOLDS: [number, string][] = [
  [0xdf, "ss"],
  [0x17f, "s"],
  [0x1e9e, "ss"],
  [0x212a, "k"],
  [0xfb00, "ff"],
  [0xfb01, "fi"],
  [0xfb02, "fl"],
  [0xfb03, "ffi"],
  [0xfb04, "ffl"],
  [0xfb05, "st"],
  [0xfb06, "st"],
];
const STATUSES = ["pending", "failed", "failure", "error", "cancelled", "timed_out"];
// What the sweep's casefold-to-ASCII characters and multi-character casefolds put in a status: İ
// casefolds to i and a combining dot, ŉ to ʼn, ς and Σ to σ.
const ODD = [...FOLDS.map(([point]) => String.fromCodePoint(point)), "İ", "ı", "Σ", "ς", "ŉ", "É"];
const ASCII_NAMES = ["ci", "lint", "build / test", "e2e", "  ", "", "tab\there", "x\u2028", "CI"];
const LATIN_NAMES = [
  "Compilación",
  "Prüfung",
  "Ångström",
  "naïve",
  "e\u0301",
  "\u0250psi",
  "\u02bcok",
  "¡Olé!",
  "\u036f",
  "œuvre",
  "\u01c5",
  "soft\u00adhyphen",
  "\u00a0nbsp",
  "\u00a0",
];
const WORDS = [
  "Сборка",
  "构建",
  "Δοκιμή",
  "ビルド",
  "اختبار",
  "בדיקה",
  "परीक्षण",
  "테스트",
  "\u03a9",
  "\u0370",
  "\u{1F680}",
  "\u2705",
  "\u{1F469}\u200d\u{1F4BB}",
  "\u{1F1FA}\u{1F1F8}",
  "ci",
  "e2e",
  "Lint",
];
const RANGES = UNSTABLE.split(",")
  .filter((item) => item !== "")
  .map((item) => item.split("-").map((hex) => Number.parseInt(hex, 16)));
/** The code points at both ends of each unstable range and just outside them. */
const BOUNDARY = RANGES.flatMap(([low = 0, high = low]) => [low - 1, low, high, high + 1]);
/** Code points Unicode 13.0 has as format (Cf), space (Zs), private-use (Co), surrogate (Cs),
 * control (Cc), line (Zl) or paragraph (Zp) separators, or leaves unassigned (Cn) through 18.0. */
const CATEGORIES = [
  0xad, 0x600, 0x61c, 0x6dd, 0x70f, 0x8e2, 0x180e, 0x200b, 0x200d, 0x200e, 0x202a, 0x2060, 0x2066,
  0xfeff, 0xfff9, 0x110bd, 0x13430, 0x1bca0, 0x1d173, 0xe0001, 0xe007f, 0xa0, 0x1680, 0x2000,
  0x200a, 0x202f, 0x205f, 0x3000, 0xe000, 0xf8ff, 0xf0000, 0x10fffd, 0xd800, 0xdbff, 0xdc00, 0xdfff,
  0x0, 0x1f, 0x7f, 0x85, 0x9f, 0x2028, 0x2029, 0x378, 0xfffe,
];

/** One to three words of the other scripts, emoji and ASCII, joined. */
const mixed = (gen: Gen): string =>
  Array.from({ length: 1 + Math.floor(gen.next() * 3) }, () => gen.pick(WORDS)).join(
    gen.pick(["", " ", "-", " / "]),
  );

/** A boundary or category code point, alone or in a name. */
function sample(gen: Gen): string {
  const char = String.fromCodePoint(gen.pick(gen.next() < 0.5 ? BOUNDARY : CATEGORIES));
  return gen.pick([char, `ci ${char}`, `Сборка${char}\u2705`]);
}

function name(gen: Gen): unknown {
  const roll = gen.next();
  if (roll < 0.02) return sample(gen);
  if (roll < 0.05) return gen.pick<unknown>([5, null, ["ci"]]);
  if (roll < 0.3) return gen.pick(ASCII_NAMES);
  if (roll < 0.5) return gen.pick(LATIN_NAMES);
  if (roll < 0.75) return mixed(gen);
  // Random text from U+00A1-U+036F and ASCII letters.
  return Array.from({ length: 1 + Math.floor(gen.next() * 6) }, () =>
    gen.next() < 0.6
      ? String.fromCodePoint(0xa1 + Math.floor(gen.next() * (0x370 - 0xa1)))
      : gen.pick(["a", "Z", "-", " ", "_"]),
  ).join("");
}

function status(gen: Gen): unknown {
  const roll = gen.next();
  if (roll < 0.05) return gen.pick<unknown>([3, null, true]);
  const word = gen.pick([...STATUSES, "success", "neutral", ""]);
  const cased = word
    .split("")
    .map((char) => (gen.next() < 0.3 ? char.toUpperCase() : char))
    .join("");
  if (roll < 0.55) return cased;
  const at = Math.floor(gen.next() * (cased.length + 1));
  const odd = gen.pick(ODD);
  // Insert, or replace the character a casefold could stand for.
  const tail = cased.slice(gen.next() < 0.5 ? at : at + 1);
  return cased.slice(0, at) + odd + tail;
}

function op(gen: Gen): unknown {
  const checks = Array.from({ length: Math.floor(gen.next() * 6) }, () => ({
    name: name(gen),
    status: status(gen),
    required: gen.next() < 0.8 ? true : gen.pick<unknown>([false, "true", 1]),
  }));
  return { head: "abc", checks: gen.next() < 0.97 ? checks : gen.pick<unknown>(["x", null]) };
}

/** Whether a check `adapter_required_checks` reads has a name with a code point whose
 * printability Python's Unicode version decides. */
function unstable(value: unknown): boolean {
  const checks = (value as { checks: unknown }).checks;
  return (
    Array.isArray(checks) &&
    checks.some(
      (check: { name: unknown; required: unknown }) =>
        check.required === true &&
        typeof check.name === "string" &&
        Array.from(check.name, (char) => char.codePointAt(0) ?? 0).some(isUnstablePoint),
    )
  );
}
const UNSTABLE_TEXT = "Python's Unicode version decides whether this text is printable";

void test("4,000 seeded check lists match Python's adapter_required_checks (B6l, #1737 R1)", (t) => {
  const gen = generator(617_120);
  const ops = Array.from({ length: 4000 }, () => op(gen));
  const oracle = python(ops);
  // The port reads the oracle's operations: casefold, not lower, and isprintable.
  assert.deepEqual([oracle.casefold, oracle.isprintable], [true, true]);
  assert.ok(
    VERIFIED_UNICODE.includes(oracle.unicode),
    `Python's Unicode ${oracle.unicode} is not one the casefold sweep was checked on`,
  );
  assert.ok(
    UNSTABLE_VERSIONS.includes(oracle.unicode),
    `Python's Unicode ${oracle.unicode} is past printable-unstable.ts; regenerate it`,
  );
  assert.deepEqual(oracle.folds, FOLDS);
  for (const [, fold] of FOLDS)
    for (const each of STATUSES) assert.ok(!each.includes(fold), `${fold} in ${each}`);
  for (const char of ["İ", "ı", "Σ", "ς", "ŉ"])
    assert.ok(!FOLDS.some(([point]) => point === char.codePointAt(0)), char);
  const printable = new Uint8Array(0x110000);
  for (const [low, high] of oracle.printable) printable.fill(1, low, high + 1);
  let open = 0;
  for (let point = 0; point < 0x110000; point++) {
    const char = String.fromCodePoint(point);
    const where = `U+${point.toString(16)}`;
    for (const check of [isPrintableName, isPrintableText]) {
      if (!isUnstablePoint(point)) assert.equal(check(char), printable[point] === 1, where);
      else assert.throws(() => check(char), { message: UNSTABLE_TEXT }, where);
    }
    if (isUnstablePoint(point)) open += 1;
  }
  assert.equal(open, 28_940);
  let deferred = 0;
  for (const [index, value] of ops.entries()) {
    const where = `op ${index}: ${JSON.stringify(value)}`;
    let got: unknown[];
    try {
      got = ["ok", adapterRequiredChecks(pyJsonLoads(JSON.stringify(value)) as PyObject)];
    } catch (error) {
      if (!(error instanceof Defer)) throw error;
      // Only a name with an unstable code point is left to Python.
      assert.ok(unstable(value), `${where}: ${error.message}`);
      assert.equal(error.message, UNSTABLE_TEXT, where);
      deferred += 1;
      continue;
    }
    assert.deepEqual(got, oracle.results[index], where);
  }
  assert.ok(deferred < ops.length * 0.05, `deferred ${deferred}`);
  t.diagnostic(
    `Unicode ${oracle.unicode}; ${open} code points open; deferred ${deferred} of ${ops.length}`,
  );
});
