import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { appendChain } from "../landing/merge-resolution.ts";
import { reviewWriter } from "./review-append.ts";

void test("chain duplicate appearing at writer lock acquisition is skipped", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "merge-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ledger.jsonl");
  const entry = { event: "merge-review-chain", resolution_run: "merge", merges: ["head"] };
  const text = JSON.stringify(entry) + "\n";
  writeFileSync(path, "");
  const locks = {
    lock<T>(_path: string, work: () => T): T {
      writeFileSync(path, text);
      return work();
    },
  };
  const write = reviewWriter(
    path,
    { map: new Map(), text: "" },
    { locks, env: { HOME: dir, AO_HOST_ID: "test" }, skillVersion: "1.0.0" },
  );
  assert.equal(appendChain(write, path, entry, Object.keys(entry)), undefined);
  assert.equal(readFileSync(path, "utf8"), text);
});
