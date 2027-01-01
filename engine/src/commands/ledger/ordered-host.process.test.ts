import assert from "node:assert/strict";
import fs, { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import test, { type TestContext } from "node:test";

import { withBeforeWrite } from "../../slice-router/wrote.ts";
import { Defer } from "../review/report-text.ts";
import { reviewWriter } from "../review/review-append.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import { AppendFailed } from "./store.ts";

function sandbox(t: TestContext, files: Record<string, string>) {
  const dir = mkdtempSync(tmpdir() + "/ordered-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [suffix, data] of Object.entries(files)) writeFileSync(dir + "/ledger" + suffix, data);
  return dir;
}

for (const route of ["held", "busy", "bad rollup", "accepted"]) {
  await test("ordered review without host id: " + route, (t) => {
    const bad = route === "bad rollup";
    const dir = sandbox(t, { "": "old\n", ".order": "M", ...(bad ? { ".rollup": "bad" } : {}) });
    const path = dir + "/ledger";
    const host = dir + "/agent-orchestration/host-id";
    let locked = false;
    let admitted = false;
    let attempted = false;
    const locks = {
      lock<T>(name: string, work: () => T): T {
        attempted = true;
        if (route === "busy") throw new Defer("busy");
        const held = holdLockDb(name);
        locked = true;
        try {
          return work();
        } finally {
          held.release();
          locked = false;
        }
      },
    };
    const ledger = new Map([["rotate_bytes", bad ? 1 : 0]]);
    const map = new Map([["preferences", new Map([["ledger", ledger]])]]);
    const write = reviewWriter(
      path,
      { map, text: "" },
      {
        env: { HOME: dir, XDG_STATE_HOME: dir },
        skillVersion: "1.0.0",
        ordered: true,
        locks,
      },
    );
    const run = () =>
      write({ event: "review-round" }, () => {
        admitted = true;
        return route === "held" ? "hold" : undefined;
      });
    if (route === "accepted") {
      let underLock = false;
      withBeforeWrite(() => {
        underLock = locked && admitted;
      }, run);
      assert.equal(underLock, true);
      const id = fs.readFileSync(host, "utf8").trim();
      assert.ok(id);
      assert.ok(fs.readFileSync(path, "utf8").includes('"host_id":"' + id + '"'));
      assert.equal(fs.readFileSync(path + ".order", "utf8"), "MM");
    } else {
      if (route === "held") assert.equal(run(), "hold");
      else assert.throws(run, Defer);
      assert.equal(fs.existsSync(host), false);
      assert.equal(fs.readFileSync(path, "utf8"), "old\n");
      assert.equal(fs.readFileSync(path + ".order", "utf8"), "M");
      if (bad) assert.equal(fs.readFileSync(path + ".rollup", "utf8"), "bad");
    }
    assert.equal(attempted, true);
    assert.equal(admitted, route !== "busy");
    assert.equal(locked, false);
  });
}

await test("existing host id preserves ordered and default review bytes", (t) => {
  for (const ordered of [true, false]) {
    const dir = sandbox(t, ordered ? { ".order": "M" } : {});
    fs.mkdirSync(dir + "/agent-orchestration");
    const host = dir + "/agent-orchestration/host-id";
    writeFileSync(host, "existing\n");
    const write = reviewWriter(
      dir + "/ledger",
      { map: new Map(), text: "" },
      {
        env: { XDG_STATE_HOME: dir },
        skillVersion: "1.0.0",
        key: () => "fixed",
        ordered,
      },
    );
    write({ event: "review-round" }, () => undefined);
    const prefix = ordered ? '{"_ledger_order":2,' : "{";
    assert.equal(
      fs.readFileSync(dir + "/ledger", "utf8"),
      prefix +
        '"event":"review-round","host_id":"existing","idempotency_key":"fixed","skill_version":"1.0.0"}\n',
    );
    assert.equal(fs.readFileSync(host, "utf8"), "existing\n");
  }
});

// Python falls back only while nothing changed, so a held or deferred admission leaves no folder.
for (const route of ["held", "deferred"])
  await test("an ordered " + route + " admission leaves a missing ledger folder absent", (t) => {
    const dir = sandbox(t, {});
    const write = reviewWriter(
      dir + "/new/ledger",
      { map: new Map(), text: "" },
      { env: { XDG_STATE_HOME: dir + "/state" }, skillVersion: "1.0.0", ordered: true },
    );
    const run = () =>
      write({ event: "review-round" }, () => {
        if (route === "deferred") throw new Defer("changed");
        return "hold";
      });
    if (route === "held") assert.equal(run(), "hold");
    else assert.throws(run, Defer);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

await test("an ordered write that cannot create the host id fails for good", (t) => {
  const dir = sandbox(t, { "": "old\n" });
  const write = reviewWriter(
    dir + "/ledger",
    { map: new Map(), text: "" },
    { env: { XDG_STATE_HOME: dir }, skillVersion: "1.0.0", ordered: true },
  );
  const original = fs.fsyncSync;
  fs.fsyncSync = () => {
    throw new Error("interrupted");
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => write({ event: "review-round" }, () => undefined), AppendFailed);
  } finally {
    fs.fsyncSync = original;
    syncBuiltinESMExports();
  }
  assert.equal(fs.readFileSync(dir + "/ledger", "utf8"), "old\n");
});
