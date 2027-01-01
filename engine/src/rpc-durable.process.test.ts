import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";

import {
  assets,
  cwd,
  effects,
  env,
  flags,
  frame,
  home,
  ledger,
  log,
  nodeArgs,
  options,
  read,
  receipt,
  request,
  result,
  state,
} from "../tooling/tests/native-keyed-fixture.ts";
import { nativeWorker } from "../tooling/tests/native-keyed-worker.ts";
import { runtimeNotes } from "./commands/ops/check-runtime.ts";
import { LanePool } from "./daemon-pool.ts";
import { workerProcess } from "./daemon-worker.ts";
process.env.NODE_OPTIONS = nativeWorker;
const { executeRpc } = await import("./rpc-executor.ts");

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
  const invalid = request("log", ["--event", "friction", "--note"]);
  assert.equal(message(rpc(invalid, false)), "Invalid params");
  assert.equal(
    message(rpc(invalid, true)),
    "Invalid params; action: correct the command and its arguments, then retry",
  );
  const unkeyed = {
    jsonrpc: "2.0",
    id: 1,
    method: "mutate",
    params: { command: "snapshot", argv: [] },
  };
  assert.equal(message(rpc(unkeyed, true)), "Invalid params");
});

void test("daemon syncs before success and on replay, off stays direct", async (t) => {
  const baseAssets = read(assets);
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
  fs.writeFileSync(assets, baseAssets);
  configure("off");
  seen.length = 0;
  fail = true;
  result(rpc(log(), false));
  result(rpc(log("off"), false));
  assert.deepEqual(seen, []);
  assert.equal(effects(), 3);
});

void test("request assets cannot switch the daemon barrier in either order", (t) => {
  const alternate = `${state}/other.yaml`;
  configure("on", alternate);
  configure("off");
  const sync = t.mock.method(fs, "fsyncSync");
  for (const selected of [
    [assets, alternate],
    [alternate, assets],
  ]) {
    for (const path of selected) {
      sync.mock.resetCalls();
      result(rpc(request("log", [...flags, "--assets", path], path === assets ? "a" : "b"), true));
      assert.equal(sync.mock.callCount() > 0, true);
    }
  }
  sync.mock.resetCalls();
  result(rpc(request("log", [...flags, "--assets", assets], "a"), false));
  assert.equal(sync.mock.callCount(), 0);
  assert.equal(
    executeRpc(
      Buffer.from(JSON.stringify(request("log", [...flags, "--assets", alternate], "b"))),
      { cwd, env, umask: 0o077 },
      { durable: false },
    ),
    undefined,
  );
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
  const invalid = request("log", ["--event", "friction", "--note"]);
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

void test("unknown log flags defer instead of dropping usage data", () => {
  const unkeyed = {
    jsonrpc: "2.0",
    id: 1,
    method: "mutate",
    params: { command: "log", argv: ["--nope"] },
  };
  const keyed = request("log", ["--nope"], "K1");
  for (const durable of [false, true, undefined]) {
    for (const call of [unkeyed, keyed]) {
      const raw = executeRpc(
        Buffer.from(JSON.stringify(call)),
        { cwd, env, umask: 0o077 },
        durable === undefined ? {} : { durable },
      );
      assert.equal(raw, undefined);
    }
  }
});

void test("standalone RPC reports recovery action on durable sync error only", (t) => {
  configure("on");
  const sync = fs.fsyncSync;
  let fail = true;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (fail && fs.fstatSync(fd).ino === fs.statSync(ledger).ino) throw new Error("EIO");
    sync(fd);
  });
  const main = "Command could not complete; check inputs and local state";
  const failed = executeRpc(Buffer.from(JSON.stringify(log("K_RPC"))), { cwd, env, umask: 0o077 });
  assert.ok(failed !== undefined);
  assert.equal(
    message(failed),
    main + "; action: restore storage access and retry with the same idempotency key",
  );
  fail = false;
  result(executeRpc(Buffer.from(JSON.stringify(log("K_RPC"))), { cwd, env, umask: 0o077 }) ?? "");
  const mismatch = request(
    "log",
    flags.map((x) => (x === "item-7" ? "other" : x)),
    "K_RPC",
  );
  const conflict = executeRpc(Buffer.from(JSON.stringify(mismatch)), { cwd, env, umask: 0o077 });
  assert.ok(conflict !== undefined);
  assert.equal(message(conflict), main);
});

void test("bare invalid idempotency key under durable reports key format action", () => {
  const main = "Command could not complete; check inputs and local state";
  const expected =
    main +
    "; action: pass a 1\u2013128 character --idempotency-key using letters, digits, '.', '_', ':' or '-'";
  for (const argv of [["--idempotency-key=bad!"], ["--idempotency-key", "bad!"]]) {
    const call = { jsonrpc: "2.0", id: 1, method: "mutate", params: { command: "log", argv } };
    assert.equal(message(rpc(call, true)), expected);
    assert.equal(message(rpc(call, false)), main);
  }
});

void test("first ledger fsync EIO keeps durable recovery and same-key replay across RPC modes", () => {
  const preload = ["--import", "data:text/javascript," + encodeURIComponent(fsyncEioHook)];
  const cli = nodeArgs()[0] ?? "";
  const invoke = (args: string[], input: string, fail: boolean) => {
    const extra = {
      AO_ENGINE: "ts",
      AO_NO_DAEMON: "1",
      ...(fail ? { AO_FAIL_FSYNC: ledger } : {}),
    };
    const run = spawnSync(process.execPath, [...(fail ? preload : []), cli, ...args], {
      ...options,
      env: { ...env, ...extra },
      input,
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout) as {
      result?: { status: number; stdout: string; stderr: string };
      error?: { code: number; message: string };
    };
  };
  const baseAssets = read(assets);
  configure("on");
  const expectedError = {
    code: -32000,
    message:
      "Command could not complete; check inputs and local state; action: restore storage access and retry with the same idempotency key",
  };
  const modes = [
    { key: "K_DIRECT", args: ["--rpc"], framed: false },
    { key: "K_WORKER", args: ["--rpc-worker"], framed: true },
    { key: "K_DURABLE", args: ["--rpc-worker", "--durable"], framed: true },
  ];
  const expectedResult = {
    status: 0,
    stdout:
      "note: used friction defaults for missing or invalid flags: --category unknown, --severity P3\n" +
      "ok: logged friction for orchard\n",
    stderr: "",
  };
  for (const [index, mode] of modes.entries()) {
    const call = log(mode.key);
    const input = mode.framed ? frame(call) : JSON.stringify(call);
    assert.deepEqual(invoke(mode.args, input, true).error, expectedError, mode.key);
    assert.deepEqual(invoke(mode.args, input, false).result, expectedResult, mode.key);
    assert.equal(effects(), index + 1, mode.key);
  }
  fs.writeFileSync(assets, baseAssets);
  configure("off");
  assert.deepEqual(invoke(["--rpc"], JSON.stringify(log("K_OFF")), true).error, {
    code: -32603,
    message: "Internal error",
  });
});

const fsyncEioHook = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const file = process.env.AO_FAIL_FSYNC;
const sync = fs.fsyncSync;
fs.fsyncSync = (fd) => {
  if (file !== undefined && fs.existsSync(file)) {
    const want = fs.statSync(file);
    const got = fs.fstatSync(fd);
    if (got.dev === want.dev && got.ino === want.ino)
      throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
  }
  return sync(fd);
};
syncBuiltinESMExports();`;

function spawnWorker(args: string[], input: string, failPath?: string) {
  const preload =
    failPath === undefined
      ? []
      : ["--import", "data:text/javascript," + encodeURIComponent(fsyncEioHook)];
  const cli = nodeArgs()[0] ?? "";
  const extra = {
    AO_ENGINE: "ts",
    AO_NO_DAEMON: "1",
    ...(failPath === undefined ? {} : { AO_FAIL_FSYNC: failPath }),
  };
  const run = spawnSync(process.execPath, [...preload, cli, ...args], {
    ...options,
    env: { ...env, ...extra },
    input,
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout) as {
    status?: string;
    result?: { status: number; stdout: string; stderr: string };
    error?: { code: number; message: string };
  };
}

function ledgerRows() {
  return fs
    .readdirSync(state)
    .filter((name) => name === "ledger.jsonl" || name.startsWith("ledger.jsonl.archive-"))
    .reduce((sum, name) => {
      const text = read(`${state}/${name}`).trim();
      return sum + (text === "" ? 0 : text.split("\n").length);
    }, 0);
}

void test("durable rotation directory fsync EIO keeps complete receipt and replays once", () => {
  fs.writeFileSync(
    assets,
    read(assets)
      .replace("preferences:", "preferences:\n  daemon:\n    durability: on")
      .replace("  ledger:", "  ledger:\n    rotate_bytes: 1"),
  );
  const before = ledgerRows();
  const call = log("K_ROT");
  const failed = spawnWorker(["--rpc-worker", "--durable"], frame(call), state);
  assert.deepEqual(failed.error, {
    code: -32000,
    message:
      "Command could not complete; check inputs and local state; action: restore storage access and retry with the same idempotency key",
  });
  assert.ok(fs.readdirSync(state).some((name) => name.startsWith("ledger.jsonl.archive-")));
  assert.ok("result" in (JSON.parse(read(receipt("K_ROT"))) as Record<string, unknown>));
  const replayed = spawnWorker(["--rpc-worker", "--durable"], frame(call));
  assert.equal(replayed.result?.status, 0);
  assert.equal(ledgerRows(), before + 1);
});

void test("pinned non-durable worker defers when selected or default assets enable durability", () => {
  const alternate = `${state}/other.yaml`;
  const baseAssets = read(assets);
  configure("on", alternate);
  configure("off");
  const first = request("log", [...flags, "--assets", alternate], "K_ALT_ON");
  assert.deepEqual(spawnWorker(["--rpc-worker", "--no-durable"], frame(first), ledger), {
    status: "defer",
  });
  assert.equal(effects(), 0);
  assert.equal(fs.existsSync(receipt("K_ALT_ON")), false);
  fs.writeFileSync(assets, baseAssets);
  configure("on");
  configure("off", alternate);
  for (const call of [
    log("K_DEF_ON"),
    request("log", [...flags, "--assets", alternate], "K_DEF_ON_ALT_OFF"),
  ]) {
    assert.deepEqual(spawnWorker(["--rpc-worker", "--no-durable"], frame(call), ledger), {
      status: "defer",
    });
  }
  assert.equal(effects(), 0);
});

void test("durable worker skips ledger fsync on unkeyed log while keyed log reports sync error", () => {
  configure("on");
  const unkeyed = {
    jsonrpc: "2.0",
    id: 1,
    method: "mutate",
    params: { command: "log", argv: flags },
  };
  const plain = spawnWorker(["--rpc-worker", "--durable"], frame(unkeyed), ledger);
  assert.ok(plain.result !== undefined);
  assert.equal(plain.result.status, 0);
  assert.equal(plain.result.stderr, "");
  assert.equal(effects(), 1);
  const keyed = spawnWorker(["--rpc-worker", "--durable"], frame(log("K_KEYED")), ledger);
  assert.deepEqual(keyed.error, {
    code: -32000,
    message:
      "Command could not complete; check inputs and local state; action: restore storage access and retry with the same idempotency key",
  });
});

void test("deferredSync restores after durable writes and EIO so later direct writes still fsync", (t) => {
  configure("on");
  const sync = fs.fsyncSync;
  const seen: number[] = [];
  let fail = true;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    const ino = fs.fstatSync(fd).ino;
    if (fail && ino === fs.statSync(ledger).ino)
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    seen.push(ino);
    sync(fd);
  });
  syncBuiltinESMExports();
  try {
    const unkeyed = {
      jsonrpc: "2.0",
      id: 1,
      method: "mutate",
      params: { command: "log", argv: flags },
    };
    assert.ok(message(rpc(log("K_LEAK"), true)).includes("action: restore storage access"));
    result(rpc(unkeyed, true));
    fail = false;
    seen.length = 0;
    result(rpc(unkeyed, false));
    assert.ok(seen.includes(fs.statSync(ledger).ino));
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

void test("unkeyed durable rotation still fsyncs directory and fails on directory EIO", async (t) => {
  const rotateAssets = read(assets)
    .replace("preferences:", "preferences:\n  daemon:\n    durability: on")
    .replace("  ledger:", "  ledger:\n    rotate_bytes: 1");
  fs.writeFileSync(assets, rotateAssets);
  const unkeyed = {
    jsonrpc: "2.0",
    id: 1,
    method: "mutate",
    params: { command: "log", argv: flags },
  };
  const before = ledgerRows();
  const failed = spawnWorker(["--rpc-worker", "--durable"], frame(unkeyed), state);
  assert.deepEqual(failed.error, { code: -32603, message: "Internal error" });
  assert.equal(ledgerRows(), before);
  assert.ok(fs.readdirSync(state).some((name) => name.startsWith("ledger.jsonl.archive-")));
  fs.writeFileSync(
    ledger,
    read(
      `${state}/${fs.readdirSync(state).find((n) => n.startsWith("ledger.jsonl.archive-")) ?? ""}`,
    ),
  );
  const sync = fs.fsyncSync;
  const seen: number[] = [];
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    seen.push(fs.fstatSync(fd).ino);
    sync(fd);
  });
  syncBuiltinESMExports();
  try {
    const worker = await workerProcess(() => {}, { durable: true, delay: 0 }, "ts");
    t.after(() => worker.close());
    result((await worker.dispatch(frame(unkeyed), null)) ?? "");
    assert.ok(seen.includes(fs.statSync(state).ino));
    assert.equal(seen.includes(fs.statSync(ledger).ino), false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

function snapshotTree(dir: string): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const path = `${dir}/${name}`;
    const info = fs.lstatSync(path);
    if (info.isDirectory()) {
      out[name] = null;
      for (const [sub, value] of Object.entries(snapshotTree(path))) out[`${name}/${sub}`] = value;
    } else out[name] = fs.readFileSync(path).toString("base64");
  }
  return out;
}

void test("durable deferred review probe leaves even cacheable archives untouched", (t) => {
  configure("on");
  const now = Date.now() + 10_000;
  t.mock.method(Date, "now", () => now);
  const before = snapshotTree(home);
  const call = request("review-round", ["--ref", "item-7", "--repo", "other"], "K_PROBE");
  assert.equal(
    executeRpc(Buffer.from(JSON.stringify(call)), { cwd, env, umask: 0o077 }, { durable: true }),
    undefined,
  );
  assert.deepEqual(snapshotTree(home), before);
});

void test("keyed durable rotation syncs directory under lock before SIGKILL after row write", () => {
  fs.writeFileSync(
    assets,
    read(assets)
      .replace("preferences:", "preferences:\n  daemon:\n    durability: on")
      .replace("  ledger:", "  ledger:\n    rotate_bytes: 1"),
  );
  const hook = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const dir = process.env.AO_DIR_MARK;
const sync = fs.fsyncSync;
const write = fs.writeSync;
let dirSynced = false;
fs.fsyncSync = (fd) => {
  sync(fd);
  if (fs.fstatSync(fd).ino === fs.statSync(dir).ino) dirSynced = true;
};
fs.writeSync = (...args) => {
  const out = write(...args);
  if (fs.existsSync(dir + "/ledger.jsonl") && fs.fstatSync(args[0]).ino === fs.statSync(dir + "/ledger.jsonl").ino) {
    fs.writeFileSync(dir + "/dir-synced", String(dirSynced));
    process.kill(process.pid, "SIGKILL");
  }
  return out;
};
syncBuiltinESMExports();`;
  const child = spawnSync(
    process.execPath,
    ["--import", "data:text/javascript," + encodeURIComponent(hook), ...nodeArgs(), "--durable"],
    {
      ...options,
      env: { ...env, AO_DIR_MARK: state },
      input: frame(log("K_ROT_KILL")),
      encoding: "utf8",
    },
  );
  assert.equal(child.signal, "SIGKILL", child.stderr);
  assert.equal(read(`${state}/dir-synced`), "true");
});

void test("unkeyed durable write to empty ledger syncs directory and fails on EIO", async (t) => {
  configure("on");
  fs.writeFileSync(ledger, "");
  const unkeyed = {
    jsonrpc: "2.0",
    id: 1,
    method: "mutate",
    params: { command: "log", argv: flags },
  };
  const failed = spawnWorker(["--rpc-worker", "--durable"], frame(unkeyed), state);
  assert.deepEqual(failed, { status: "defer" });
  assert.equal(read(ledger), "");
  const sync = fs.fsyncSync;
  const seen: number[] = [];
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    seen.push(fs.fstatSync(fd).ino);
    sync(fd);
  });
  syncBuiltinESMExports();
  try {
    const worker = await workerProcess(() => {}, { durable: true, delay: 0 }, "ts");
    t.after(() => worker.close());
    result((await worker.dispatch(frame(unkeyed), null)) ?? "");
    assert.ok(seen.includes(fs.statSync(state).ino));
    assert.equal(seen.includes(fs.statSync(ledger).ino), false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
