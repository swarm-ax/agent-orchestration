import assert from "node:assert/strict";
import test from "node:test";

import { parseJson } from "./io.ts";

const float = (value: unknown): unknown => ({ "\0float": value });

const read: [string, string, unknown][] = [
  ["no number", '{"a":"v1.x"}', { a: "v1.x" }],
  ["integers", '{"a":[1,-20]}', { a: [1, -20] }],
  ["a float after a colon", '{"a": 1.0}', { a: float(1) }],
  ["an exponent in a list", "[1,2e3]", [1, float(2000)]],
  ["a float alone", "-5E1", float(-50)],
  ["a float after a string with quotes", '{"a":"\\"\\\\","b":1.5}', { a: '"\\', b: float(1.5) }],
  ["a time of day in a string", '{"at":"10:00:37.123","n":1}', { at: "10:00:37.123", n: 1 }],
  ["a float inside a string", '{"a":": 1.5"}', { a: ": 1.5" }],
  ["a spelled constant inside a string", '{"a":"NaN Infinity"}', { a: "NaN Infinity" }],
  ["a long run of digits in a string", `{"a":"${"7".repeat(200)}"}`, { a: "7".repeat(200) }],
];

for (const [name, raw, expected] of read)
  void test(`parseJson reads ${name}`, () => {
    assert.deepEqual(parseJson(raw), expected);
  });

for (const raw of ["NaN", '{"a":-Infinity}', "[1e999]", `[${"9".repeat(400)}]`])
  void test(`parseJson leaves ${raw.slice(0, 20)} to Python`, () => {
    assert.throws(() => parseJson(raw));
  });
