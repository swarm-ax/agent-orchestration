import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  assets,
  cwd,
  effects,
  env,
  flags,
  frame,
  ledger,
  log,
  nodeArgs,
  options,
  read,
  receipt,
  request,
  result,
  state,
} from "../tooling/tests/rpc-key-fixture.ts";
import { runtimeNotes } from "./commands/ops/check-runtime.ts";
import { LanePool } from "./daemon-pool.ts";
import { workerProcess } from "./daemon-worker.ts";
import { executeRpc } from "./rpc-executor.ts";

function configure(mode: string, path = assets) {
  fs.writeFileSync(
    path,
    read(assets).replace("preferences:", "preferences:\n  daemon:\n    durability: " + mode),
  );
}
function rpc(call: ReturnType<typeof log>, durable: boolean) {
  const raw = executeRpc(
    Buffer.from(JSON.stringify(call)),
    { cwd, env, umask: 0o077 },
    { durable },
  );
  assert.ok(raw !== undefined);
  return raw;
}
function message(raw: string) {
  return (JSON.parse(raw) as { error: { message: string } }).error.message;
}
void test("error actions only for durable keyed mutations", () => {
  result(rpc(log(), false));
  const mismatch = request(
    "log",
    flags.map((x) => (x === "item-7" ? "other" : x)),
  );
  const main = "Command could not complete; check inputs and local state";
  assert.equal(message(rpc(mismatch, false)), main);
  assert.equal(
    message(rpc(mismatch, true)),
    main +
      "; action: reuse the original command and arguments for this key or pass a new --idempotency-key",
  );
  const invalid = request("log", ["--nope"]);
  assert.equal(message(rpc(invalid, false)), "Invalid params");
  assert.equal(
    message(rpc(invalid, true)),
    "Invalid params; action: correct the command and its arguments, then retry",
  );
  invalid.params.argv = ["--nope"];
  assert.equal(message(rpc(invalid, true)), "Invalid params");
});

void test("daemon syncs before success and on replay, off stays direct", async (t) => {
  configure("on");
  const sync = fs.fsyncSync;
  const seen: number[] = [];
  let fail = true;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    const inode = fs.fstatSync(fd).ino;
    if (fail && inode === fs.statSync(ledger).ino) throw new Error("EIO");
    sync(fd);
    seen.push(inode);
  });
  const worker = await workerProcess(() => {}, { durable: true, delay: 25 }, "ts");
  t.after(() => worker.close());
  assert.equal(worker.child, undefined);
  const send = async () => (await worker.dispatch(frame(log()), null)) ?? "";
  assert.equal(
    message(await send()),
    "Command could not complete; check inputs and local state; action: restore storage access and retry with the same idempotency key",
  );
  fail = false;
  for (const key of ["fresh", undefined]) {
    const call = log(key);
    seen.length = 0;
    result((await worker.dispatch(frame(call), null)) ?? "");
    for (const path of [ledger, receipt(key), state])
      assert.ok(seen.includes(fs.statSync(path).ino));
  }
  seen.length = 0;
  fail = true;
  result(rpc(log(), false));
  result(rpc(log("off"), false));
  assert.deepEqual(seen, []);
  assert.equal(effects(), 3);
});

void test("request assets cannot switch the daemon barrier in either order", (t) => {
  const alternate = join(state, "other.yaml");
  configure("on", alternate);
  configure("off");
  const sync = t.mock.method(fs, "fsyncSync");
  for (const durable of [true, false]) {
    for (const selected of [
      [assets, alternate],
      [alternate, assets],
    ]) {
      for (const path of selected) {
        sync.mock.resetCalls();
        result(
          rpc(request("log", [...flags, "--assets", path], path === assets ? "a" : "b"), durable),
        );
        assert.equal(sync.mock.callCount() > 0, durable);
      }
    }
  }
  assert.equal(effects(), 2);
});

void test("lane pool forwards durability to the TypeScript worker", async (t) => {
  const pool = new LanePool({
    backend: "ts",
    durable: true,
    maxWorkers: 1,
    timeoutMs: 10000,
    canUsePython: () => false,
    onSpawnPython: () => assert.fail("unexpected Python fallback"),
  });
  t.after(() => pool.close());
  const invalid = request("log", ["--nope"]);
  assert.equal(
    message(await pool.dispatch(frame(invalid).trimEnd(), invalid)),
    "Invalid params; action: correct the command and its arguments, then retry",
  );
});

void test("SIGKILL after sync before reply leaves one replayable row", () => {
  const hook = `import fs from "node:fs";
 const sync=fs.fsyncSync;
 fs.fsyncSync=fd=>{
  sync(fd);
  if(fs.fstatSync(fd).ino===fs.statSync(process.env.HOME).ino) process.kill(process.pid,"SIGKILL");
 };`;
  const args = [
    "--import",
    "data:text/javascript," + encodeURIComponent(hook),
    ...nodeArgs(),
    "--durable",
  ];
  const input = frame(log());
  const child = spawnSync(process.execPath, args, { ...options, input, encoding: "utf8" });
  assert.equal(child.signal, "SIGKILL", child.stderr);
  assert.equal(child.stdout, "");
  assert.equal(effects(), 1);
  const before = read(ledger);
  const saved = result(read(receipt()));
  assert.deepEqual(result(rpc(log(), true)), saved);
  assert.equal(read(ledger), before);
});

void test("check notes configured group_commit_ms even at zero", () => {
  const prefs = new Map([["daemon", new Map([["group_commit_ms", 0]])]]);
  assert.deepEqual(
    runtimeNotes(prefs, {}, undefined, { allowPython: false, defaultEngine: "ts" }),
    [
      "note: the TypeScript daemon syncs each durable mutation separately; remove preferences.daemon.group_commit_ms",
    ],
  );
});
