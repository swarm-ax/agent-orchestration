// Python's json.loads, float repr and the forge exception classes (B6a1: cases.md Q1, Q3, Q4),
// on literal cases and on the gh output recorded for the fixture.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import {
  CalledProcessError,
  DupKeyError,
  FailedRequiredChecks,
  floatRepr,
  get,
  GraphQLRejection,
  isDict,
  isList,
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
import type { PyJson, PyObject } from "./entry.ts";
import { pyJsonLoadsLenient } from "./py-json.ts";

type Call = { source: string; rc: number; stdout: string; stderr: string };
const recorded = (
  JSON.parse(readFileSync(new URL("fixtures/gh-recorded.json", import.meta.url), "utf8")) as {
    calls: Call[];
  }
).calls;

function dict(value: PyJson | undefined): PyObject {
  assert.ok(isDict(value), JSON.stringify(value));
  return value;
}

/** Dicts as plain objects, for content checks on keys whose order JS keeps. */
function plain(value: PyJson | undefined): unknown {
  if (isList(value)) return value.map(plain);
  if (!isDict(value)) return value;
  return Object.fromEntries([...value.entries()].map(([key, item]) => [key, plain(item)]));
}

const entries = (value: PyJson | undefined) => [...dict(value).entries()];

const decodeError = (text: string, unique = false) =>
  assert.throws(() => pyJsonLoads(text, unique), JsonDecodeError, JSON.stringify(text));

void test("json.loads keeps ints apart from floats and reads Python's literals", () => {
  assert.deepEqual(plain(pyJsonLoads(' {"a": [1, -7, 2.5, true, false, null, "x"]}\r\n')), {
    a: [1, -7, new PyFloat(2.5), true, false, null, "x"],
  });
  assert.ok(Object.is(pyJsonLoads("-0"), 0));
  const floats: [string, string][] = [
    ["1.0", "1.0"],
    ["1E+2", "100.0"],
    ["-0.0", "-0.0"],
    ["2.5e-3", "0.0025"],
    ["1e400", "inf"],
    ["-1e400", "-inf"],
    ["NaN", "nan"],
    ["Infinity", "inf"],
    ["-Infinity", "-inf"],
  ];
  for (const [text, repr] of floats) {
    const value = pyJsonLoads(text);
    assert.ok(value instanceof PyFloat, text);
    assert.equal(String(value), repr, text);
  }
  assert.equal(pyJsonLoads(String.raw`"\u00e9\/\b\f\n\r\t\"\\"`), 'é/\b\f\n\r\t"\\');
  assert.equal(pyJsonLoads(String.raw`"\ud83d\ude00"`), "\u{1f600}");
  assert.equal(pyJsonLoads(String.raw`"\ud800x\udc00"`), "\ud800x\udc00");
  assert.equal(pyJsonLoads('"tab\x7f\u2028"'), "tab\x7f\u2028");
});

void test("a repeated key keeps its first place and last value, or raises when unique", () => {
  assert.deepEqual(entries(pyJsonLoads('{"a": 1, "b": 2, "a": 3}')), [
    ["a", 3],
    ["b", 2],
  ]);
  assert.throws(() => pyJsonLoads('{"a": 1, "b": {"c": 1, "c": 1}}', true), {
    constructor: DupKeyError,
    message: "duplicate key",
  });
  // The hook runs when an object closes: an inner repeat wins over later syntax errors.
  assert.throws(() => pyJsonLoads('[{"a": 1, "a": 2}, oops', true), DupKeyError);
  decodeError('{"a": 1, "a": 2', true);
  assert.deepEqual(plain(pyJsonLoads('{"a": 1, "b": 2}', true)), { a: 1, b: 2 });
});

void test("object keys follow Python dict rules, whatever JS objects do with the key", () => {
  // [text, entries in Python's order, has a repeat]: integer-like keys (JS lists array indices
  // first, up to 2**32 - 2), keys a plain object inherits or treats specially, and repeats keep
  // first appearance order, the last value and Python's key count.
  const rows: [string, [string, PyJson][], boolean][] = [
    [
      '{"z": 1, "2": 2, "z": 3}',
      [
        ["z", 3],
        ["2", 2],
      ],
      true,
    ],
    [
      '{"z": 1, "2": 2}',
      [
        ["z", 1],
        ["2", 2],
      ],
      false,
    ],
    [
      '{"b": 1, "4294967294": 2, "4294967295": 3, "a": 4}',
      [
        ["b", 1],
        ["4294967294", 2],
        ["4294967295", 3],
        ["a", 4],
      ],
      false,
    ],
    [
      '{"-0": 1, "01": 2, "1.0": 3, "0": 4, "": 5}',
      [
        ["-0", 1],
        ["01", 2],
        ["1.0", 3],
        ["0", 4],
        ["", 5],
      ],
      false,
    ],
    [
      '{"constructor": 1, "toString": 2, "hasOwnProperty": 3, "valueOf": 4}',
      [
        ["constructor", 1],
        ["toString", 2],
        ["hasOwnProperty", 3],
        ["valueOf", 4],
      ],
      false,
    ],
    // Python compares keys by code point and never normalizes: a precomposed and a decomposed é
    // are two keys, also under `_no_dup_pairs`.
    [
      '{"é": 1, "e\\u0301": 2}',
      [
        ["é", 1],
        ["e\u0301", 2],
      ],
      false,
    ],
    [
      '{"\\u00e9": 1, "e\u0301": 2}',
      [
        ["é", 1],
        ["e\u0301", 2],
      ],
      false,
    ],
    [
      '{"x": 0, "__proto__": 7, "x": 1, "9": 2}',
      [
        ["x", 1],
        ["__proto__", 7],
        ["9", 2],
      ],
      true,
    ],
  ];
  for (const [text, want, repeats] of rows) {
    const value = dict(pyJsonLoads(text));
    assert.deepEqual([...value.entries()], want, text);
    assert.equal(value.size, want.length, text);
    for (const [key, item] of want) assert.equal(get(value, key), item, `${text} ${key}`);
    if (repeats) assert.throws(() => pyJsonLoads(text, true), DupKeyError, text);
    else assert.deepEqual(entries(pyJsonLoads(text, true)), want, text);
  }
  const proto = dict(pyJsonLoads('{"__proto__": {"polluted": 1}}', true));
  assert.equal(Object.getPrototypeOf(proto), Map.prototype);
  assert.deepEqual(entries(get(proto, "__proto__")), [["polluted", 1]]);
  assert.ok(!("polluted" in {}));
  const empty = dict(pyJsonLoads("{}"));
  for (const key of ["constructor", "toString", "__proto__", "0", "size"])
    assert.equal(get(empty, key), undefined, key);
});

void test("text Python rejects raises JsonDecodeError, a ValueError", () => {
  for (const text of [
    "",
    " ",
    "\ufeff{}",
    "\u2028{}",
    "\f1",
    "{'a': 1}",
    "[1,]",
    '{"a": 1,}',
    '"a\nb"',
    '"a\x00"',
    String.raw`"\x"`,
    String.raw`"\u12g4"`,
    String.raw`"\u12"`,
    "01",
    "1.",
    "1e",
    "-",
    "-NaN",
    "nul",
    "True",
    "[1] 2",
    '"abc',
    "{1: 2}",
    '{"a" 1}',
    "[1 2]",
  ])
    decodeError(text);
  assert.ok(new JsonDecodeError("x") instanceof PyValueError);
});

void test("integers past 2**53 and nesting near Python's recursion limit defer", () => {
  assert.equal(pyJsonLoads("9007199254740991"), 9007199254740991);
  assert.throws(() => pyJsonLoads("9007199254740993"), Defer);
  assert.throws(() => pyJsonLoads("-123456789012345678901234567890"), Defer);
  const nested = (depth: number) => "[".repeat(depth) + "]".repeat(depth);
  assert.ok(isList(pyJsonLoads(nested(200))));
  assert.throws(() => pyJsonLoads(nested(201)), Defer);
  assert.throws(() => pyJsonLoads('{"a":'.repeat(201) + "1" + "}".repeat(201)), Defer);
});

void test("an exact read keeps Python's int past 2**53, to 640 digits (B6m)", () => {
  const exact = (text: string) => pyJsonLoads(text, false, true);
  assert.equal(exact("9007199254740991"), 9007199254740991);
  assert.equal(exact("-0"), 0);
  for (const text of ["9007199254740992", "-9007199254740993", "123456789012345678901234567890"]) {
    const value = exact(text);
    assert.ok(value instanceof PyInt, text);
    assert.equal(value.value, BigInt(text));
    assert.equal(String(value), text);
  }
  const nested = exact('{"n": [12345678901234567890, 1.5, 7], "m": -98765432109876543210}');
  assert.ok(isDict(nested));
  const list = get(nested, "n");
  assert.ok(isList(list) && list[0] instanceof PyInt && list[1] instanceof PyFloat);
  assert.equal(list[2], 7);
  const m = get(nested, "m");
  assert.ok(m instanceof PyInt && m.value === -98765432109876543210n);
  // A fraction or an exponent makes a float, as in Python.
  for (const text of ["9007199254740993.0", "9007199254740993e0", "1e400"])
    assert.ok(exact(text) instanceof PyFloat, text);
  // Python from 3.10.7 refuses int text past PYTHONINTMAXSTRDIGITS digits (never set below 640),
  // and earlier releases take any length, so a longer int defers.
  assert.ok(exact("9".repeat(640)) instanceof PyInt);
  assert.ok(exact("-" + "9".repeat(640)) instanceof PyInt);
  assert.throws(() => exact("9".repeat(641)), Defer);
  assert.throws(() => exact("-" + "1".repeat(641)), Defer);
  // The default read still defers.
  assert.throws(() => pyJsonLoads("9007199254740993"), Defer);
  assert.throws(() => pyJsonLoads("[9007199254740993]", true), Defer);
  // A big int prints its digits, and never becomes a JS number or JSON text unnoticed.
  const big = exact("9007199254740993");
  assert.ok(big instanceof PyInt);
  assert.equal(String(big), "9007199254740993");
  assert.throws(() => Number(big), Defer);
  assert.throws(() => JSON.stringify([big]), Defer);
});

void test("a surrogate pair split between a literal and an escape defers", () => {
  // Python joins only an escaped pair; a literal half next to an escaped half stays two code
  // points, which a JS string cannot tell from the joined pair. Text decoded from bytes has no
  // lone surrogate, so only a string built in memory reaches these rows.
  for (const text of [
    '"\ud83d\\ude00"',
    '"\\ud83d\ude00"',
    '"\\ud83d\ude00x"',
    '"a\udbff\\udc00b"',
    '{"\ud83d\\ude00": 1}',
    '["\\ud800\udfff"]',
  ]) {
    assert.throws(() => pyJsonLoads(text), Defer, JSON.stringify(text));
    assert.throws(() => pyJsonLoads(text, true), Defer, JSON.stringify(text));
  }
  // [text, value]: halves Python keeps or joins the same way a JS string does. A lone high escape
  // before `\u{...}` trips Node's type stripper, so pairs next to one are spelled as two units.
  const kept: [string, string][] = [
    ['"\\ud83d\\ude00"', "\u{1f600}"],
    ['"\u{1f600}"', "\u{1f600}"],
    ['"\ud83d\\ud83d\\ude00"', "\ud83d\ud83d\ude00"],
    ['"\ud83dx\\ude00"', "\ud83dx\ude00"],
    ['"\\ude00\ud83d"', "\ude00\ud83d"],
    ['"\u{1f600}\\udc00"', "\u{1f600}\udc00"],
    ['"\\ud800\ud83d\ude00"', "\ud800\ud83d\ude00"],
    ['"\ud83d\\u0041"', "\ud83dA"],
  ];
  for (const [text, value] of kept) assert.equal(pyJsonLoads(text), value, JSON.stringify(text));
});

void test("float repr is Python's shortest round trip with its exponent rule", () => {
  const cases: [number, string][] = [
    [15, "15.0"],
    [0.05, "0.05"],
    [1e-5, "1e-05"],
    [0.0001, "0.0001"],
    [1e15, "1000000000000000.0"],
    [1e16, "1e+16"],
    [1.5e16, "1.5e+16"],
    [14.999870300292969, "14.999870300292969"],
    [1.2345678901234568e17, "1.2345678901234568e+17"],
    [5e-324, "5e-324"],
    [1.7976931348623157e308, "1.7976931348623157e+308"],
    [0.1 + 0.2, "0.30000000000000004"],
    [-2.5, "-2.5"],
    [-0, "-0.0"],
    [Number.NaN, "nan"],
    [Number.POSITIVE_INFINITY, "inf"],
    [Number.NEGATIVE_INFINITY, "-inf"],
  ];
  for (const [value, repr] of cases) assert.equal(floatRepr(value), repr, String(value));
});

void test("recorded gh output decodes to the fields the adapter reads", () => {
  const by = (source: string) => {
    const call = recorded.find((row) => row.source.startsWith(source));
    assert.ok(call, source);
    return call;
  };
  const stacked = dict(pyJsonLoads(by("gh api pulls/1525").stdout, true));
  assert.deepEqual(plain(get(stacked, "stack")), {
    base: { ref: "main", sha: "7879e2186279fac0f0a3c7a56ba4733231fa11c3" },
    id: 5591194,
    number: 1526,
    position: 2,
    size: 2,
  });
  const merged = dict(pyJsonLoads(by("gh api pulls/1533").stdout, true));
  assert.equal(get(merged, "merged"), true);
  assert.equal(get(merged, "stack"), undefined);
  const stacks = pyJsonLoads(by("gh api stacks?pull_request=1525").stdout, true);
  assert.ok(isList(stacks) && stacks.length === 1);
  assert.equal(get(dict(get(dict(stacks[0]), "base")), "ref"), "main");
  const missing = dict(pyJsonLoads(by("gh api pulls/999999").stdout, true));
  assert.equal(get(missing, "status"), "404");
  const graphql = dict(pyJsonLoads(by("gh api graphql (missing").stdout, true));
  assert.deepEqual(plain(get(graphql, "data")), { repository: { pullRequest: null } });
  // gh 2.108 prints a hint on stderr even when the call succeeds; it is not JSON.
  decodeError(by("gh api pulls/1525").stderr);
  for (const call of recorded)
    if (call.rc === 0)
      assert.ok(
        isDict(pyJsonLoads(call.stdout, true)) || isList(pyJsonLoads(call.stdout, true)),
        call.source,
      );
});

void test("the exception classes carry Python's texts", () => {
  const pending = new PendingRequiredChecks("abc", ["CI", "build"]);
  assert.equal(
    pending.message,
    "wait for required checks on abc, then rerun this command (pending: CI, build)",
  );
  assert.deepEqual(pending.names, ["CI", "build"]);
  const failed = new FailedRequiredChecks("abc", ["CI"]);
  assert.equal(failed.message, "required checks failed on abc (failed: CI)");
  assert.equal(new DupKeyError().message, "duplicate key");
  assert.equal(new GraphQLRejection("x").single, true);
  assert.equal(new GraphQLRejection("x", false).single, false);
  assert.equal(new UnknownRequiredChecks("x").command, null);
  assert.equal(new UnknownRequiredChecks("x", "gh pr checks 7").command, "gh pr checks 7");
  const called = new CalledProcessError(1, "out", null);
  assert.deepEqual([called.returncode, called.stdout, called.stderr], [1, "out", null]);
  assert.equal(
    String(new TimeoutExpired(new PyFloat(14.999870300292969)).timeout),
    "14.999870300292969",
  );
  assert.equal(String(new TimeoutExpired(15).timeout), "15");
  // The message spells a float as Python's repr and an int as its digits.
  assert.equal(new TimeoutExpired(new PyFloat(15)).message, "Command timed out after 15.0 seconds");
  assert.equal(new TimeoutExpired(15).message, "Command timed out after 15 seconds");
  assert.equal(new PyOSError(null).strerror, null);
});

void test("each exception class extends the class its Python counterpart extends", () => {
  // The process test checks every pair against issubclass in Python; this pins the direct bases.
  const bases: [
    abstract new (...args: never[]) => Error,
    abstract new (...args: never[]) => Error,
  ][] = [
    [PyValueError, Error],
    [JsonDecodeError, PyValueError],
    [PyUnicodeError, PyValueError],
    [DupKeyError, PyValueError],
    [LandingRetry, PyValueError],
    [QueueOutcomeUnknown, PyValueError],
    [GraphQLRejection, PyValueError],
    [UnknownRequiredChecks, PyValueError],
    [PendingRequiredChecks, LandingRetry],
    [FailedRequiredChecks, LandingRetry],
    [SubprocessError, Error],
    [CalledProcessError, SubprocessError],
    [TimeoutExpired, SubprocessError],
    [PyOSError, Error],
    [PyKeyError, Error],
    [PyTypeError, Error],
  ];
  for (const [child, base] of bases) assert.equal(Object.getPrototypeOf(child), base, child.name);
});

void test("the lenient reader reads past the shared depth like the recursive one", () => {
  const wrap = (text: string) => "[".repeat(200) + text + "]".repeat(200);
  const inner = (value: PyJson): PyJson | undefined => {
    let found: PyJson | undefined = value;
    for (let depth = 0; depth < 200; depth++) found = isList(found) ? found[0] : undefined;
    return found;
  };
  for (const text of [
    "[]",
    "{}",
    "[ [ ] , { } ]",
    '{"a":[1,2.0,{"b":null}],"c":{"d":[],"a":"x"},"a":true}',
    '[{"a" : 1 , "b":[[3],4]}, "s", NaN, 9007199254740993]',
  ])
    assert.deepEqual(inner(pyJsonLoadsLenient(wrap(text))), pyJsonLoads(text, false, true), text);
  for (const text of ["[", "[1}", '{"a":1]', "[1,]", '{"a"}', '{"a":1,}', "{1:2}", "[1 2]"])
    assert.throws(() => pyJsonLoadsLenient(wrap(text)), JsonDecodeError, text);
  assert.throws(() => pyJsonLoadsLenient(wrap("[]") + "x"), JsonDecodeError);
  assert.throws(() => pyJsonLoads(wrap("[]"), false, true), Defer);
  const deep = (depth: number) => "[".repeat(depth) + "]".repeat(depth);
  assert.equal(isList(pyJsonLoadsLenient(deep(50_200))), true);
  assert.throws(() => pyJsonLoadsLenient(deep(50_201)), Defer);
  assert.throws(() => pyJsonLoads("1".repeat(641), false, true), Defer);
  assert.deepEqual(pyJsonLoadsLenient("1".repeat(4300)), new PyInt(BigInt("1".repeat(4300))));
  assert.throws(() => pyJsonLoadsLenient("-" + "1".repeat(4301)), Defer);
});
