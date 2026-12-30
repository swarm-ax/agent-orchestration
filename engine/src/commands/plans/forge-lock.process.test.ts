// Python's forge cache writers and `updateCache` take one lock, so neither loses the other's write.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { FRESH, none, sandbox } from "../../../tooling/test-fixtures/plans-forge.fixture.ts";
import { holdLockDb, tryLockDb } from "../shared/lock-db.ts";
import { updateCache } from "./forge-file.ts";

const SCRIPTS = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const entry = `{"state": "open", "ts": "${FRESH}"}`;
/** `_forge_states` with a canned forge: it writes `o/py#2` to the cache beside `argv[2]`. */
const WRITER = `
import sys, datetime
sys.path.insert(0, sys.argv[1])
import orch
refs = orch._sibling_module("orch_item_refs")
refs._forge_lookup = lambda core, wanted, options, cache, now: ({}, {**cache, "o/py": {"2": ${entry}}})
print("start", flush=True)
orch._forge_states({"o/py": {2}}, {"forge_cache_ttl_seconds": 60}, sys.argv[2], datetime.datetime.now())
`;
/** Holds Python's lock on \`argv[2]\` until a line arrives, then writes \`o/py#2\` under it. */
const HOLDER = `
import sys
sys.path.insert(0, sys.argv[1])
import orch
with orch._sqlite_lock(sys.argv[2] + ".lock.sqlite"):
    print("start", flush=True)
    sys.stdin.readline()
    import time
    time.sleep(0.5)
    orch._atomic_text(sys.argv[2], '{"o/py": {"2": ${entry}}}\\n')
`;

async function python(t: TestContext, script: string, path: string) {
  const child = spawn("python3", ["-I", "-B", "-c", script, SCRIPTS, path], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const exited = once(child, "exit");
  const [line] = (await once(child.stdout, "data")) as [Buffer];
  assert.equal(line.toString(), "start\n");
  return { child, exited };
}

const addOwn = (path: string): boolean =>
  updateCache(
    path,
    () => undefined,
    (latest) => new Map(latest).set("o/ts", new Map()),
  );

/** The issue flow's `_save`: the other Python writer, keyed beside the refs. */
const FLOW_WRITER = `
import sys
sys.path.insert(0, sys.argv[1])
import orch
flow = orch._sibling_module("orch_issue_flow")
print("start", flush=True)
flow._save(orch, orch._sibling_module("orch_item_refs"), sys.argv[2], "o/py", ${entry})
`;

/** Runs a Python writer of the cache while the engine holds the lock, then lets it finish. */
async function heldWhilePythonWrites(t: TestContext, script: string, target: "assets" | "cache") {
  const { path, read } = sandbox(t, none);
  const lock = holdLockDb(`${path}.lock.sqlite`);
  const argument = target === "assets" ? join(dirname(path), "assets.yaml") : path;
  const { child, exited } = await python(t, script, argument);
  await delay(1000);
  assert.equal(child.exitCode, null);
  assert.equal(existsSync(path), false);
  writeFileSync(path, '{"o/ts": {}}\n');
  lock.release();
  assert.deepEqual(await exited, [0, null]);
  return read();
}

void test("a Python writer waits for the engine's lock and keeps its write", async (t) => {
  const written = await heldWhilePythonWrites(t, WRITER, "assets");
  assert.equal(written, `{"o/ts": {}, "o/py": {"2": ${entry}}}\n`);
});

void test("the issue flow's save waits for the engine's lock and keeps its write", async (t) => {
  const written = await heldWhilePythonWrites(t, FLOW_WRITER, "cache");
  assert.ok(written.startsWith('{"o/ts": {}, '), written);
  assert.ok(written.includes('{"o/py": {'), written);
});

void test("the engine waits for Python's lock and keeps its write", async (t) => {
  const { path, read } = sandbox(t, none);
  const { child, exited } = await python(t, HOLDER, path);
  assert.equal(tryLockDb(`${path}.lock.sqlite`), undefined);
  child.stdin.end("go\n");
  assert.equal(addOwn(path), true);
  assert.equal(read(), `{"o/py": {"2": ${entry}}, "o/ts": {}}\n`);
  assert.deepEqual(await exited, [0, null]);
});
