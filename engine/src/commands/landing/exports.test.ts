// `commands/entry.ts` re-exports every command module with `export *`, which drops a name two
// modules export (TS2308): no landing export may share a name with a module it re-exports beside it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import * as landing from "./entry.ts";

const COMMANDS = new URL("../", import.meta.url);
const EXPORT = 'export * from "./';
const siblings = readFileSync(new URL("entry.ts", COMMANDS), "utf8")
  .split("\n")
  .filter((line) => line.startsWith(EXPORT) && line !== `${EXPORT}landing/entry.ts";`)
  .map((line) => line.slice(EXPORT.length, -2));

void test("landing exports no name another command module exports", async () => {
  assert.ok(siblings.length >= 8, siblings.join(" "));
  const modules = await Promise.all(
    siblings.map(async (path) => [path, await import(new URL(path, COMMANDS).href)] as const),
  );
  const clashes = modules.flatMap(([path, module]) =>
    Object.keys(landing)
      .filter((key) => Object.hasOwn(module as object, key))
      .map((key) => `${path}: ${key}`),
  );
  assert.deepEqual(clashes, []);
});
