import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { isCheckoutRoot, selfEntry } from "./self-entry.ts";

await test("selfEntry returns src/cli.ts in a source checkout", () => {
  const expected = resolve(join(dirname(fileURLToPath(import.meta.url)), "cli.ts"));
  assert.equal(selfEntry(), expected);
});

await test("isCheckoutRoot checks for src/cli.ts", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ao-self-entry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(isCheckoutRoot(dir), false);
  mkdirSync(join(dir, "src"), { recursive: true });
  assert.equal(isCheckoutRoot(dir), false);
  writeFileSync(join(dir, "src", "cli.ts"), "");
  assert.equal(isCheckoutRoot(dir), true);
});
