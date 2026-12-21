// Python str.strip() parity: the whitespace set and leading/trailing/mixed shapes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { strip } from "./yaml.ts";

const reference = String.raw`
import json, sys
texts = json.load(sys.stdin)
print(json.dumps({
    "space": [c for c in range(0x10000) if chr(c).isspace()],
    "strip": [text.strip() for text in texts],
}))
`;

const texts = [
  "\x1c\x1d a \x1e\x1f",
  "\u00a0a\u00a0b\u00a0",
  "\u3000\t a\u3000\u3000",
  "\ufeff a \ufeff",
  "\u200b a \u200b",
  "\u180e a \u180e",
  " \u0085\u2028\u2029\u202f\u205f\u1680\u2000\u200a x \v\f\r\n",
  "a b",
  "",
  "   ",
  "\u{1f600} a \u{1f600}",
];

void test("strips the same whitespace set as Python str.strip()", () => {
  const result = spawnSync("python3", ["-c", reference], {
    encoding: "utf8",
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify(texts),
  });
  assert.equal(result.status, 0, result.stderr);
  const expected = JSON.parse(result.stdout) as { space: number[]; strip: string[] };
  const space: number[] = [];
  for (let code = 0; code < 0x10000; code++) {
    const char = String.fromCharCode(code);
    if (strip(`a${char}`) === "a") space.push(code);
  }
  assert.deepEqual(space, expected.space);
  assert.deepEqual(texts.map(strip), expected.strip);
});
