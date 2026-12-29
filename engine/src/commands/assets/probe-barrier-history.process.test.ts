import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { preflightQuotaHistory } from "./probe-quota-history.ts";

const iso = "2026-12-25T12:00:00+00:00";
const rows = ["alpha", "beta"].map((provider) => ({
  provider,
  window: "5h",
  used_percent: 20,
  resets_at: null,
}));
function fixture(t: TestContext) {
  const cwd = fs.mkdtempSync(join(tmpdir(), "probe-retained-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  return {
    cwd,
    env: { HOME: cwd, AO_HOST_ID: "fixture" },
    ledger: "history",
    iso,
    min: 15,
    assetsText: "providers: []\n",
    splitPolicy: "defer",
  } as const;
}
void test("unknown batch uses one retained publisher, deduplicating a concurrent row", (t) => {
  const f = fixture(t);
  const publish = preflightQuotaHistory(f, undefined);
  assert.deepEqual(fs.readdirSync(f.cwd), []);
  const path = join(f.cwd, f.ledger);
  const other = JSON.stringify({ event: "quota-sample", ts: iso, ...rows[0] }) + "\n";
  fs.writeFileSync(path, other);
  publish(rows);
  const saved = fs.readFileSync(path, "utf8");
  assert.ok(saved.startsWith(other));
  assert.equal(saved.trimEnd().split("\n").length, 2);
  assert.ok(saved.slice(other.length).includes("beta"));
  assert.throws(() => publish(rows), pythonRegex("already attempted"));
  assert.equal(fs.readFileSync(path, "utf8"), saved);
});
void test("retargeting between preparation and publish consumes the attempt before locking", (t) => {
  const f = fixture(t);
  for (const dir of ["old", "new"]) fs.mkdirSync(join(f.cwd, dir));
  const link = join(f.cwd, "current");
  fs.symlinkSync("old", link);
  const publish = preflightQuotaHistory({ ...f, ledger: "current/history" }, rows);
  fs.unlinkSync(link);
  fs.symlinkSync("new", link);
  assert.throws(() => publish(rows), pythonRegex("path changed"));
  assert.throws(() => publish(rows), pythonRegex("already attempted"));
  for (const dir of ["old", "new"]) assert.deepEqual(fs.readdirSync(join(f.cwd, dir)), []);
});
