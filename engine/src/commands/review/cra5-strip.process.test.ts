// #617 CRA-5: Python str.strip() parity across all 1,114,112 Unicode code points (leading and trailing).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { strip } from "../../core/yaml.ts";

void test("strip parity: core strip matches Python str.strip() on all 1,114,112 code points", () => {
  const py = spawnSync(
    "python3",
    [
      "-B",
      "-c",
      "import json; print(json.dumps([i for i in range(0x110000) if chr(i).isspace()]))",
    ],
    { encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(py.status, 0, py.stderr);
  const pySpaces = new Set(JSON.parse(py.stdout) as number[]);
  for (let cp = 0; cp < 0x110000; cp++) {
    const ch = String.fromCodePoint(cp);
    const expected = pySpaces.has(cp) ? "x" : `${ch}x`;
    const expectedTrail = pySpaces.has(cp) ? "x" : `x${ch}`;
    assert.equal(strip(`${ch}x`), expected, `leading U+${cp.toString(16).toUpperCase()}`);
    assert.equal(strip(`x${ch}`), expectedTrail, `trailing U+${cp.toString(16).toUpperCase()}`);
  }
});
