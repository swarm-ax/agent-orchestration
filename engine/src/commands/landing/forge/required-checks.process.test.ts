// Differential test of `orch_landing.adapter_required_checks` against the Python oracle: seeded
// check lists with Latin, other-script, unprintable and blank names, and statuses in any case or
// holding characters whose casefold is not ASCII or spans several characters. Two sweeps pin the
// facts the port relies on, for the Unicode tables of the Python that runs the test:
// - every non-ASCII code point whose `str.casefold()` is ASCII, which no status can hold;
// - `str.isprintable()` of each code point in U+00A1-U+036F, which `isPrintableName` decides.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Defer } from "../../review/report-text.ts";
import { adapterRequiredChecks, isPrintableName, pyJsonLoads } from "./entry.ts";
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
    "printable": [chr(cp).isprintable() for cp in range(0xA1, 0x370)],
    "results": [run(op) for op in json.load(sys.stdin)],
}))
`;

interface Oracle {
  readonly unicode: string;
  readonly casefold: boolean;
  readonly isprintable: boolean;
  readonly folds: [number, string][];
  readonly printable: boolean[];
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

/** The Unicode versions both sweeps ran on: CI's Python 3.12 and the development host's 3.14. A
 * runner with other tables fails here until the sweeps are checked against it. */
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
const OTHER_NAMES = ["Сборка", "构建", "\u03a9", "\u0370", "\u{1F680}"];

function name(gen: Gen): unknown {
  const roll = gen.next();
  if (roll < 0.012) return gen.pick(OTHER_NAMES);
  if (roll < 0.05) return gen.pick<unknown>([5, null, ["ci"]]);
  if (roll < 0.45) return gen.pick(ASCII_NAMES);
  if (roll < 0.75) return gen.pick(LATIN_NAMES);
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

/** Whether a check `adapter_required_checks` reads has a name past U+036F. */
function pastLatin(value: unknown): boolean {
  const checks = (value as { checks: unknown }).checks;
  return (
    Array.isArray(checks) &&
    checks.some(
      (check: { name: unknown; required: unknown }) =>
        check.required === true &&
        typeof check.name === "string" &&
        Array.from(check.name, (char) => char.codePointAt(0) ?? 0).some((point) => point > 0x36f),
    )
  );
}

void test("4,000 seeded check lists match Python's adapter_required_checks (B6l)", (t) => {
  const gen = generator(617_120);
  const ops = Array.from({ length: 4000 }, () => op(gen));
  const oracle = python(ops);
  // The port reads the oracle's operations: casefold, not lower, and isprintable.
  assert.deepEqual([oracle.casefold, oracle.isprintable], [true, true]);
  assert.ok(
    VERIFIED_UNICODE.includes(oracle.unicode),
    `Python's Unicode ${oracle.unicode} is not one the sweeps were checked on`,
  );
  assert.deepEqual(oracle.folds, FOLDS);
  for (const [, fold] of FOLDS)
    for (const each of STATUSES) assert.ok(!each.includes(fold), `${fold} in ${each}`);
  for (const char of ["İ", "ı", "Σ", "ς", "ŉ"])
    assert.ok(!FOLDS.some(([point]) => point === char.codePointAt(0)), char);
  assert.equal(oracle.printable.length, 0x370 - 0xa1);
  for (const [index, printable] of oracle.printable.entries()) {
    const char = String.fromCodePoint(0xa1 + index);
    assert.equal(isPrintableName(char), printable, `U+${(0xa1 + index).toString(16)}`);
  }
  let deferred = 0;
  for (const [index, value] of ops.entries()) {
    const where = `op ${index}: ${JSON.stringify(value)}`;
    let got: unknown[];
    try {
      got = ["ok", adapterRequiredChecks(pyJsonLoads(JSON.stringify(value)) as PyObject)];
    } catch (error) {
      if (!(error instanceof Defer)) throw error;
      // Only a name past U+036F is left to Python's tables.
      assert.ok(pastLatin(value), `${where}: ${error.message}`);
      deferred += 1;
      continue;
    }
    assert.deepEqual(got, oracle.results[index], where);
  }
  assert.ok(deferred < ops.length * 0.05, `deferred ${deferred}`);
  t.diagnostic(`Unicode ${oracle.unicode}; deferred ${deferred} of ${ops.length}`);
});
