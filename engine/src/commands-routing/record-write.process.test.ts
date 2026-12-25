// The one check of the append that no sequential call reaches: a gate recorded between the first
// read of the gate index and the lock.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { markOf } from "./ledger-mark.ts";
import { append } from "./record-write.ts";

await test("the pending gate is read again under the lock, before the row", () => {
  const home = mkdtempSync(join(tmpdir(), "record-write-"));
  try {
    const [ledger, assetsPath] = [join(home, "ledger.jsonl"), join(home, "assets.yaml")];
    writeFileSync(ledger, "");
    writeFileSync(assetsPath, "version: 1\n");
    const ungated = () => {
      throw new Error("gated");
    };
    const read = { mark: markOf(ledger), roots: [], inputs: "" };
    const target = { ledger, assetsPath, assets: new Map(), ...read, ungated };
    const env = { HOME: home, XDG_STATE_HOME: home, AO_HOST_ID: "h", PATH: process.env.PATH };
    const row = new Map([["event", "select-receipt"]]);
    assert.throws(() => append({ ...target, env }, row as never, "run-1"), { message: "gated" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
