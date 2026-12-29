import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { releaseRows } from "./release-rows.ts";

const row = (more: object): string =>
  JSON.stringify({ event: "dispatch", repo: "demo", ref: "1", ...more }) + "\n";

void test("a release keeps only the reservations of its repository", (t) => {
  const root = mkdtempSync(join(tmpdir(), "release-rows-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, "ledger.jsonl");
  writeFileSync(
    ledger,
    row({}) + row({ repo: "other" }) + row({ event: "friction" }) + row({ ref: 2 }),
  );
  const { rows, inexact } = releaseRows(ledger, "demo");
  assert.deepEqual(rows, [{ event: "dispatch", repo: "demo", ref: "1" }]);
  assert.equal(inexact.size, 0);
});
