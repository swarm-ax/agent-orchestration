// Differential test of what the port does with a Python int past 2**53 from an exact read (B6m):
// `str`, `repr`, `json.dumps`, truthiness and `==` against ints, floats, bools, None and text
// around 2**53 and 2**60, each against Python's own value of the same JSON text.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Defer } from "../../review/report-text.ts";
import { PyInt, pyDumps, pyEq, pyJsonLoads, pyStr, pyTruthy, reprJson } from "./entry.ts";
import { generator } from "./gh-harness.process.test.ts";

const root = resolve(fileURLToPath(new URL("../../../../../", import.meta.url)));
const reference = String.raw`
import json, sys
def run(op):
    value = json.loads(op[0])
    return [str(value), repr(value), json.dumps(value), bool(value),
            [value == json.loads(other) for other in op[1]]]
print(json.dumps([run(op) for op in json.load(sys.stdin)]))
`;

// Scalars around 2**53 and 2**60, as ints, floats and text.
const SCALARS = [
  "0",
  "-0",
  "7",
  "-42",
  "9007199254740991",
  "-9007199254740991",
  "9007199254740992",
  "9007199254740993",
  "-9007199254740993",
  "1152921504606846976",
  "12345678901234567890",
  "18446744073709551616",
  "-" + "9".repeat(40),
  "9".repeat(640),
  "9007199254740992.0",
  "9007199254740993.0",
  "1.152921504606847e18",
  "1.2345678901234567e19",
  "1e19",
  "1.5",
  "-0.0",
  "Infinity",
  "NaN",
  "true",
  "false",
  "null",
  '"9007199254740993"',
];

type Op = readonly [string, readonly string[]];

function python(ops: readonly Op[]): unknown[] {
  const result = spawnSync("python3", ["-c", reference], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify(ops),
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as unknown[];
}

const exact = (text: string) => pyJsonLoads(text, false, true);

function local([text, others]: Op): unknown {
  const value = exact(text);
  const equal = others.map((other) => pyEq(value, exact(other)));
  return [pyStr(value), reprJson(value), pyDumps(value), pyTruthy(value), equal];
}

void test("str, repr, json.dumps, truthiness and == of ints past 2**53 match Python (B6m)", () => {
  const gen = generator(617_64);
  const ops: Op[] = [
    ...[
      '[NaN, {"x":true}]',
      '[NaN, {"x":1.0}]',
      '{"b":[1],"a":null}',
      '{"a":null,"b":[true]}',
      '[9007199254740993, "ab"]',
    ].map((text): Op => [text, ['[NaN, {"x":1}]', '{"a":null,"b":[1]}', "[false]", "{}"]]),
    ...SCALARS.map((text): Op => [text, SCALARS]),
    ...Array.from({ length: 1200 }, (): Op => [
      gen.pick(SCALARS),
      Array.from({ length: 6 }, () => gen.pick(SCALARS)),
    ]),
  ];
  const expected = python(ops);
  let big = 0;
  for (const [index, op] of ops.entries()) {
    let got: unknown;
    try {
      got = local(op);
    } catch (error) {
      if (error instanceof Defer) assert.fail(`op ${index} deferred: ${error.message}`);
      throw error;
    }
    assert.deepEqual(got, expected[index], JSON.stringify(op));
    if (exact(op[0]) instanceof PyInt) big += 1;
  }
  // Every scalar meets every other once; the generated ops repeat them in other orders.
  assert.ok(big > 300, `${big} ops on an int past 2**53`);
  const equalities = expected.flatMap((result) => (result as [...unknown[], boolean[]])[4]);
  assert.ok(equalities.filter(Boolean).length > 300, "equal pairs");
});
