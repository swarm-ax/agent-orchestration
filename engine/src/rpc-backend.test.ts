import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { readDurability } from "./rpc-backend.ts";

const preference = (value: string) => `preferences:\n  daemon:\n    durability: ${value}\n`;

await test("readDurability follows each edit of the file and of the path", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ao-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const [one, two] = [dir + "/one.yaml", dir + "/two.yaml"];
  writeFileSync(one, preference("on"));
  writeFileSync(two, preference("off"));
  for (const path of [one, two, one, two])
    assert.deepEqual(readDurability(path), { state: path === one ? "on" : "off" });
  writeFileSync(two, preference("on "));
  assert.deepEqual(readDurability(two), { state: "on" });
  assert.deepEqual(readDurability(dir + "/missing.yaml"), { state: "off" });
});
