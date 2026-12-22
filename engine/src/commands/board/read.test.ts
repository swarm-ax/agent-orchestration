import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { readJson } from "./read.ts";

function read(text: string): unknown {
  const dir = mkdtempSync(join(tmpdir(), "board-read-"));
  try {
    const path = join(dir, "x.json");
    writeFileSync(path, text);
    return readJson(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void test("plain integers of up to 15 digits and any string content are read", () => {
  assert.deepEqual(read('{"a":[1,-20,0,123456789012345],"b":"1.0 \\" 2e5 9999999999999999"}'), {
    a: [1, -20, 0, 123456789012345],
    b: '1.0 " 2e5 9999999999999999',
  });
  assert.deepEqual(read('[true,false,null,"e","-"]'), [true, false, null, "e", "-"]);
});

void test("a number Python reads differently defers", () => {
  for (const text of ["[1.0]", "[1e5]", "[1E2]", "[-0.5]", "[1234567890123456]", '{"a":[2,1.5]}'])
    assert.throws(() => read(text), { message: "number form needs Python" }, text);
});

void test("input that is not JSON defers as such", () => {
  assert.throws(() => read("{nope"), { message: "input is not plain JSON" });
});

void test("an input nested far deeper than Python reads defers", () => {
  const deep = (levels: number) => "[".repeat(levels) + "]".repeat(levels);
  assert.deepEqual(read(deep(3)), [[[]]]);
  assert.throws(() => read(deep(5000)), { message: "input is nested too deeply" });
});
