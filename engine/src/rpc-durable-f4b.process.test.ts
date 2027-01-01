import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";

import {
  assets,
  env,
  flags,
  frame,
  ledger,
  log,
  nodeArgs,
  options,
  read,
  receipt,
  state,
} from "../tooling/tests/native-keyed-fixture.ts";
import { appendLine } from "./commands/ledger/store.ts";
import { workerProcess } from "./daemon-worker.ts";

const marker = ledger + ".dir-sync-pending";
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

function configureRotate(mode: string) {
  fs.writeFileSync(
    assets,
    read(assets)
      .replace("preferences:", "preferences:\n  daemon:\n    durability: " + mode)
      .replace("  ledger:", "  ledger:\n    rotate_bytes: 1"),
  );
}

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

const unkeyed = {
  jsonrpc: "2.0",
  id: 1,
  method: "mutate",
  params: { command: "log", argv: flags },
};

function disableRotate() {
  fs.writeFileSync(assets, read(assets).replace("rotate_bytes: 1", "rotate_bytes: 0"));
}

void test("keyed rotate dir EIO leaves obligation so next unkeyed durable write syncs dir", async (t) => {
  configureRotate("on");
  const failed = spawnWorker(["--rpc-worker", "--durable"], frame(log("K_F4B_OK")), state);
  assert.equal(failed.error?.code, -32000);
  assert.equal(fs.existsSync(marker), true);
  disableRotate();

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
    const reply = JSON.parse((await worker.dispatch(frame(unkeyed), null)) ?? "{}") as {
      result?: { status: number };
    };
    assert.equal(reply.result?.status, 0);
    assert.ok(seen.includes(fs.statSync(state).ino));
    assert.equal(fs.existsSync(marker), false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

function spawnCli(args: string[], failPath?: string) {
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
  return spawnSync(process.execPath, [...preload, cli, ...args], {
    ...options,
    env: { ...env, ...extra },
    encoding: "utf8",
  });
}

void test("keyed rotate dir EIO followed by unkeyed durable write under EIO refuses", () => {
  configureRotate("on");
  const keyed = spawnWorker(["--rpc-worker", "--durable"], frame(log("K_F4B_FAIL")), state);
  assert.equal(keyed.error?.code, -32000);
  assert.equal(fs.existsSync(marker), true);
  const before = ledgerRows();
  disableRotate();

  const second = spawnWorker(["--rpc-worker", "--durable"], frame(unkeyed), state);
  assert.equal(second.result, undefined);
  assert.deepEqual(second.error, { code: -32603, message: "Internal error" });
  assert.equal(ledgerRows(), before);
  assert.equal(fs.existsSync(marker), true);

  const rpcReply = spawnWorker(["--rpc"], JSON.stringify(unkeyed), state);
  assert.equal(rpcReply.result, undefined);
  assert.deepEqual(rpcReply.error, { code: -32603, message: "Internal error" });
  assert.equal(ledgerRows(), before);
  assert.equal(fs.existsSync(marker), true);

  const direct = spawnCli(["log", ...flags], state);
  assert.equal(direct.status, 1, direct.stdout + direct.stderr);
  assert.ok(direct.stderr.includes("skipped Python fallback"), direct.stderr);
  assert.equal(ledgerRows(), before);
  assert.equal(fs.existsSync(marker), true);

  // Once EIO clears, direct CLI and --rpc both succeed and clear the marker.
  const directOk = spawnCli(["log", ...flags]);
  assert.equal(directOk.status, 0, directOk.stdout + directOk.stderr);
  assert.equal(ledgerRows(), before + 1);
  assert.equal(fs.existsSync(marker), false);

  fs.writeFileSync(marker, "");
  const rpcOk = spawnWorker(["--rpc"], JSON.stringify(unkeyed));
  assert.equal(rpcOk.result?.status, 0);
  assert.equal(ledgerRows(), before + 2);
  assert.equal(fs.existsSync(marker), false);
});

void test("same-key replay after keyed rotate dir EIO clears the obligation", () => {
  configureRotate("on");
  const call = log("K_F4B_REPLAY");
  const before = ledgerRows();
  const failed = spawnWorker(["--rpc-worker", "--durable"], frame(call), state);
  assert.equal(failed.error?.code, -32000);
  assert.ok("result" in (JSON.parse(read(receipt("K_F4B_REPLAY"))) as Record<string, unknown>));
  assert.equal(fs.existsSync(marker), true);

  const replayed = spawnWorker(["--rpc-worker", "--durable"], frame(call));
  assert.equal(replayed.result?.status, 0);
  assert.equal(ledgerRows(), before + 1);
  assert.equal(fs.existsSync(marker), false);
});

void test("off mode never creates, reads, or clears the dir-sync obligation marker", (t) => {
  configureRotate("off");
  const failed = spawnWorker(["--rpc-worker", "--no-durable"], frame(unkeyed), state);
  assert.deepEqual(failed.error, { code: -32603, message: "Internal error" });
  assert.equal(fs.existsSync(marker), false);

  disableRotate();
  fs.writeFileSync(ledger, '{"event":"seed"}\n');
  fs.writeFileSync(marker, "");
  const sync = fs.fsyncSync;
  const seen: number[] = [];
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    seen.push(fs.fstatSync(fd).ino);
    sync(fd);
  });
  syncBuiltinESMExports();
  try {
    appendLine(ledger, '{"event":"off"}\n', false, undefined, undefined, 0);
    assert.equal(fs.existsSync(marker), true);
    assert.deepEqual(seen, []);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
