import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import test, { type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { Defer } from "../review/report-text.ts";
import { reviewWriter } from "../review/review-append.ts";
import { appendStream } from "./ordered-store.ts";
import { AppendFailed } from "./store.ts";

// Run the same interrupted rotation or unsupported companion against a fresh Python store.
function python(dir: string, companion?: Record<string, unknown>) {
  const result = spawnSync(
    "python3",
    [
      "-B",
      "-c",
      `
import json,sys,orch_ledger as ledger,orch_store
from types import SimpleNamespace
path,case=sys.argv[1:]
store=orch_store.JsonlStore(ledger,path,lambda:SimpleNamespace(layout="single",rotate_bytes=1,optimistic_attempts=2))
if case:
    store.commit(False,lambda:([{"event":"review-round"},json.loads(case)],None),scan=False,paired=True)
else:
    def fail(folder):
        raise OSError("interrupted")
    ledger._sync_directory=fail
    try:
        store.commit(False,lambda:([{"event":"gate"}],None),scan=False)
    except OSError as exc:
        assert str(exc)=="interrupted"
    else:
        raise AssertionError("expected interrupted rotation")
`,
      dir + "/ledger",
      companion === undefined ? "" : JSON.stringify(companion),
    ],
    {
      cwd: new URL("../../../../skills/agent-orchestration/scripts/", import.meta.url),
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        XDG_STATE_HOME: dir,
        XDG_CONFIG_HOME: dir,
        AO_HOST_ID: "h",
      },
    },
  );
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""]);
}
function sandbox(t: TestContext, files: Record<string, string>) {
  const dir = mkdtempSync(tmpdir() + "/ordered-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [suffix, data] of Object.entries(files)) writeFileSync(dir + "/ledger" + suffix, data);
  return dir;
}
const split = { split: true, telemetry: false, rotateAt: 0, usageRotateAt: 0, durable: false };

await test("unsupported review values defer before any lock or layout switch", (t) => {
  for (const bad of [{ x: 1.5 }, { x: 2 ** 53 }, { "1": "x" }]) {
    const dir = sandbox(t, { "": "old", ".order": "S" });
    const write = reviewWriter(
      dir + "/ledger",
      { map: new Map(), text: "" },
      { env: { AO_HOST_ID: "h" }, skillVersion: "1.0.0", ordered: true },
    );
    assert.throws(() => write({ event: "review-round" }, () => undefined, undefined, bad), Defer);
    assert.deepEqual(readdirSync(dir).sort(), ["ledger", "ledger.order"]);
    assert.equal(fs.readFileSync(dir + "/ledger.order", "utf8"), "S");
    python(dir, bad);
    assert.equal(fs.readFileSync(dir + "/ledger.order", "utf8"), "SMM");
    const rows = fs
      .readFileSync(dir + "/ledger", "utf8")
      .trim()
      .split("\n");
    assert.equal(rows.length, 2);
    assert.ok((rows[1] ?? "").includes(JSON.stringify(bad).slice(1, -1)));
  }
});
await test("a directory sync failure after rename or create is final before ready", (t) => {
  const original = fs.fsyncSync;
  fs.fsyncSync = (fd) => {
    if (fs.fstatSync(fd).isDirectory()) throw new Error("interrupted");
    original(fd);
  };
  syncBuiltinESMExports();
  try {
    for (const files of [{ "": "old" }, {}]) {
      const path = sandbox(t, files) + "/ledger";
      let ready = false;
      assert.throws(
        () =>
          appendStream(
            path,
            {
              ...split,
              split: false,
              rotateAt: 1,
              durable: true,
              ready: () => {
                ready = true;
              },
            },
            () => ['{"event":"gate"}\n'],
          ),
        AppendFailed,
      );
      assert.equal(ready, false);
      if (files[""] !== undefined) {
        const other = sandbox(t, files);
        python(other);
        const suffix = ".archive-0000000000000001";
        assert.equal(
          fs.readFileSync(path + suffix, "utf8"),
          fs.readFileSync(other + "/ledger" + suffix, "utf8"),
        );
        assert.equal(fs.existsSync(path), fs.existsSync(other + "/ledger"));
      }
    }
  } finally {
    fs.fsyncSync = original;
    syncBuiltinESMExports();
  }
});
