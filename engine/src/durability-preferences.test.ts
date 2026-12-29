import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { durability } from "./idempotency-durable.ts";

void test("split keys and Unicode spaces retain the global durability preference", (t) => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), "durability-preferences-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "assets.yaml");
  for (const key of [
    "durability\n      ",
    '"durability" # sync\n      ',
    "durability\u00a0",
    "durability\u2009",
    "durability\u00a0# sync\n      ",
    "durability\u2009# sync\n      ",
  ]) {
    fs.writeFileSync(path, `preferences:\n  daemon: {mode: on, ${key}: on}\n`);
    assert.equal(durability(path), "on", JSON.stringify(key));
  }
});

void test("comments and an explicit off preference resolve to off", (t) => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), "durability-preferences-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "assets.yaml");
  for (const text of [
    " \t# durability: on\n",
    "preferences:\n  daemon:\n    durability: off\n",
    "\u00a0# durability\n",
    "\u2009# durability\n",
  ]) {
    fs.writeFileSync(path, text);
    assert.equal(durability(path), "off", JSON.stringify(text));
  }
});
