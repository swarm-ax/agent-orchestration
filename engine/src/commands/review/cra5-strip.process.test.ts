// #617 CRA-5: Python str.strip() parity across whitespace, control, U+FEFF, and U+200B code points.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { strip } from "../../core/yaml.ts";

void test("strip parity: core strip matches Python str.strip() across whitespace, ctrl, U+FEFF, and U+200B", () => {
  const chars = [
    "\t",
    "\n",
    "\v",
    "\f",
    "\r",
    "\x1c",
    "\x1d",
    "\x1e",
    "\x1f",
    " ",
    "\x85",
    "\xa0",
    "\u1680",
    "\u2000",
    "\u2001",
    "\u2002",
    "\u2003",
    "\u2004",
    "\u2005",
    "\u2006",
    "\u2007",
    "\u2008",
    "\u2009",
    "\u200a",
    "\u200b",
    "\u2028",
    "\u2029",
    "\u202f",
    "\u205f",
    "\u3000",
    "\ufeff",
  ];
  const samples = chars.flatMap((ch) => [
    `${ch}github.com/acme/widget#42`,
    `github.com/acme/widget#42${ch}`,
  ]);
  const py = spawnSync(
    "python3",
    [
      "-B",
      "-c",
      "import json, sys; print(json.dumps([s.strip() for s in json.loads(sys.stdin.read())]))",
    ],
    { input: JSON.stringify(samples), encoding: "utf8", timeout: 15_000 },
  );
  assert.equal(py.status, 0, py.stderr);
  const expected = JSON.parse(py.stdout) as string[];
  const actual = samples.map((s) => strip(s));
  assert.deepEqual(actual, expected);
});
