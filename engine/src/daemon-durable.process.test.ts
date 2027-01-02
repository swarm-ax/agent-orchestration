import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import process from "node:process";
import test, { type TestContext } from "node:test";

import { client, isolate, query } from "../tooling/daemon-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../tooling/process-timeout.fixture.ts";

type Reply = {
  id?: unknown;
  result?: { status: number; stdout: string; pid?: number; ts_backend?: boolean };
  error?: { code: number; message: string };
};
const recovery = "action: restore storage access and retry with the same idempotency key";
const needsPython = "This call requires Python; action: ";
const health = { jsonrpc: "2.0", id: 1, method: "daemon.health" };

/** Fails or kills on a sync of the ledger while the matching file exists, and records every sync. */
const hook = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const dir = process.env.AO_TEST_DIR, sync = fs.fsyncSync;
fs.fsyncSync = (fd) => {
  const info = fs.fstatSync(fd);
  const ledger = fs.statSync(dir + "/ledger.jsonl", { throwIfNoEntry: false });
  if (info.ino === ledger?.ino) {
    if (fs.existsSync(dir + "/kill")) process.kill(process.pid, "SIGKILL");
    if (fs.existsSync(dir + "/eio")) throw Object.assign(new Error("EIO"), { code: "EIO" });
    fs.appendFileSync(dir + "/synced", "1");
  }
  return sync(fd);
};
syncBuiltinESMExports();`;

const call = (command: string, argv: string[], method = "mutate") => ({
  jsonrpc: "2.0",
  id: 7,
  method,
  params: { command, argv },
});
const friction = "--event friction --ref demo --note note --repo orchard".split(" ");
const log = (key: string) => call("log", [...friction, "--idempotency-key=" + key]);

async function setup(t: TestContext, durability: string) {
  const { dir, start } = isolate(t);
  cpSync("contracts", dir + "/engine/contracts", { recursive: true });
  const settings = (mode: string, extra = "") =>
    writeFileSync(
      dir + "/assets.yaml",
      `preferences:\n  daemon:\n    mode: on\n    durability: ${mode}\n${extra}`,
    );
  settings(durability);
  const { remote } = await client(dir);
  const ask = async (request: unknown) =>
    JSON.parse((await remote(JSON.stringify(request), undefined, 30_000)) ?? "null") as Reply;
  const boot = async () => {
    const child = start();
    await once(child.stdout, "data", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
    return child;
  };
  const rows = () =>
    existsSync(dir + "/ledger.jsonl")
      ? readFileSync(dir + "/ledger.jsonl", "utf8")
          .trim()
          .split("\n").length
      : 0;
  return { dir, settings, ask, boot, rows, remote };
}

function refuses(reply: Reply, text: string) {
  assert.ok(reply.error?.message.includes(text) === true, JSON.stringify(reply));
}

function trace(dir: string) {
  process.env.AO_TEST_DIR = dir;
  process.env.NODE_OPTIONS = "--import=data:text/javascript," + encodeURIComponent(hook);
}

/** The first `python3` on PATH only leaves a mark. */
function trapPython(dir: string) {
  mkdirSync(dir + "/bin");
  writeFileSync(dir + "/bin/python3", `#!/bin/sh\ntouch '${dir}/python-ran'\nexit 97\n`);
  chmodSync(dir + "/bin/python3", 0o755);
  process.env.PATH = `${dir}/bin:${process.env.PATH ?? ""}`;
}

function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const path = entry.parentPath + "/" + entry.name;
    if (path.startsWith(dir + "/ao/")) continue;
    out[path] = entry.isFile() ? readFileSync(path, "base64") : "";
  }
  return out;
}

await test("a default durable daemon runs TypeScript and never acknowledges an unsynced write", async (t) => {
  const { dir, ask, boot, rows } = await setup(t, "on");
  trace(dir);
  const child = await boot();
  assert.equal((await ask(health)).result?.ts_backend, true);

  writeFileSync(dir + "/eio", "");
  refuses(await ask(log("eio")), recovery);
  refuses(await ask(log("eio")), recovery);
  rmSync(dir + "/eio");
  assert.equal((await ask(log("eio"))).result?.status, 0);
  assert.equal(rows(), 1);

  writeFileSync(dir + "/kill", "");
  const closed = once(child, "close", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
  refuses(await ask(log("kill")), "Mutation outcome unknown");
  await closed;
  assert.equal(child.signalCode, "SIGKILL");
  rmSync(dir + "/kill");
  await boot();
  await ask(log("kill"));
  assert.equal(rows(), 2, "the retry adds no second row");
});

await test("a daemon started with durability off syncs a call whose assets now say on", async (t) => {
  const { dir, settings, ask, boot, rows } = await setup(t, "off");
  trace(dir);
  await boot();
  const pid = (await ask(health)).result?.pid;
  writeFileSync(dir + "/eio", "");
  settings("on");
  refuses(await ask(log("on")), recovery);
  rmSync(dir + "/eio");
  assert.equal((await ask(log("on"))).result?.status, 0);
  assert.equal(rows(), 1);
  assert.ok(existsSync(dir + "/synced"));
  // An edit back to off applies to the next call as well.
  rmSync(dir + "/synced");
  settings("off");
  assert.equal((await ask(log("on"))).result?.status, 0);
  assert.equal(existsSync(dir + "/synced"), false);
  assert.equal((await ask(health)).result?.pid, pid);
});

await test("a Python worker gets the barrier its caller asks for", async (t) => {
  for (const backend of ["python", ""]) {
    await t.test("AO_DAEMON_BACKEND=" + backend, async (sub) => {
      const { dir, settings, ask, boot } = await setup(sub, "off");
      writeFileSync(
        dir + "/engine/bridge.py",
        `import json, sys
durable = sys.argv[-1] == "--durable"
for line in sys.stdin:
    parts = line.rstrip().split("\\t")
    assert len(parts) == (3 if durable else 2)
    print(json.dumps(dict(jsonrpc="2.0", id=json.loads(parts[-1])["id"], result=dict(status=0, stdout=str(durable), stderr=""))), flush=True)
`,
      );
      process.env.AO_DAEMON_BACKEND = backend;
      await boot();
      const slow = call("probe", ["--idempotency-key=slow"]);
      const pinned = "  runtime:\n    slice_overrides:\n      log: python\n      probe: python\n";
      const seen = async (request: object) => (await ask(request)).result?.stdout;
      for (const mode of ["off", "on", "off"]) {
        settings(mode, pinned);
        const expected = mode === "on" ? "True" : "False";
        assert.equal(await seen(log("fast")), expected, mode);
        assert.equal(await seen(slow), expected, mode);
      }
      settings("on", pinned);
      assert.equal(
        await seen(call("log", friction, "query")),
        "False",
        "only keyed mutations sync",
      );
    });
  }
});

await test("AO_ALLOW_PYTHON=0 refuses before effects and keeps the daemon up", async (t) => {
  for (const owner of ["daemon", "caller"]) {
    await t.test("set by the " + owner, async (sub) => {
      const { dir, settings, ask, boot, rows, remote } = await setup(sub, "on");
      trapPython(dir);
      if (owner === "daemon") process.env.AO_ALLOW_PYTHON = "0";
      await boot();
      if (owner === "daemon") delete process.env.AO_ALLOW_PYTHON;
      else process.env.AO_ALLOW_PYTHON = "0";
      const pid = (await ask(health)).result?.pid;
      const before = tree(dir);
      const refused = [
        call("probe", ["--idempotency-key=k1"]),
        call("log", ["--nope", "--idempotency-key=k2"]),
        call("board", ["--json"], "query"),
      ];
      for (const request of refused) {
        const reply = await ask(request);
        assert.equal(reply.id, 7);
        assert.equal(reply.error?.code, -32000, JSON.stringify(reply));
        // The executor may refuse first, in its own words.
        assert.ok(reply.error.message.includes("Python; action: "), reply.error.message);
        assert.ok(reply.error.message.includes("AO_ALLOW_PYTHON"), reply.error.message);
      }
      const batch = (await ask(refused)) as unknown as Reply[];
      assert.deepEqual(
        batch.map((item) => item.error?.code),
        [-32000, -32000, -32000],
      );
      const { id: _, ...notification } = call("log", ["--nope", "--idempotency-key=k3"]);
      assert.equal(await remote(JSON.stringify(notification)), "");
      assert.equal((await ask({ ...health, method: "nope" })).error?.code, -32601);
      assert.deepEqual(tree(dir), before);

      settings("on", "  runtime:\n    engine: python\n");
      const pinned = await ask(log("k4"));
      refuses(pinned, "Python is disabled by AO_ALLOW_PYTHON=0");
      settings("on", "  runtime:\n    slice_overrides:\n      log: python\n");
      refuses(await ask(log("k4")), needsPython);
      settings("on", "  runtime:\n    engine: hybrid\n");
      assert.equal(rows(), 0);
      assert.equal((await ask(log("k4"))).result?.status, 0);
      assert.equal(rows(), 1);
      assert.equal((await ask(JSON.parse(query(7)))).result?.status, 0);
      assert.equal((await ask(health)).result?.pid, pid);
      assert.equal(existsSync(dir + "/python-ran"), false);
    });
  }
});

await test("a Python daemon refuses a caller that disables Python", async (t) => {
  const { ask, boot, rows } = await setup(t, "off");
  process.env.AO_DAEMON_BACKEND = "python";
  await boot();
  process.env.AO_ALLOW_PYTHON = "0";
  refuses(await ask(log("no")), needsPython);
  delete process.env.AO_ALLOW_PYTHON;
  process.env.AO_ENGINE = "TS";
  refuses(await ask(log("no")), "action: unset AO_ENGINE");
  assert.equal(rows(), 0);
  delete process.env.AO_ENGINE;
  assert.equal((await ask(log("yes"))).result?.status, 0);
  assert.equal(rows(), 1);
});

await test("without Python, unreadable assets refuse calls until they are repaired", async (t) => {
  const { dir, settings, ask, boot } = await setup(t, "off");
  process.env.AO_ALLOW_PYTHON = "0";
  writeFileSync(dir + "/assets.yaml", "- a\n");
  await boot();
  settings("off");
  assert.equal((await ask(health)).result?.ts_backend, true);
  assert.equal((await ask(log("repaired"))).result?.status, 0);
});

await test("a durable TypeScript daemon does not guess an interpreter it cannot identify", async (t) => {
  const { dir, ask, boot, rows } = await setup(t, "on");
  process.env.PATH = `relative:${process.env.PATH ?? ""}`;
  process.env.AO_DAEMON_BACKEND = "ts";
  await boot();
  const reply = await ask(call("probe", ["--idempotency-key=k"]));
  refuses(reply, "Python unavailable");
  assert.equal(rows(), 0);
  assert.equal(existsSync(dir + "/.idempotency"), false);
});

await test("non-durable daemon refuses --assets durability:on under AO_ALLOW_PYTHON=0 before effects", async (t) => {
  const { dir, ask, boot, rows } = await setup(t, "off");
  trapPython(dir);
  process.env.AO_ALLOW_PYTHON = "0";
  const alternate = dir + "/durable-other.yaml";
  writeFileSync(alternate, "preferences:\n  daemon:\n    mode: on\n    durability: on\n");
  await boot();
  const before = tree(dir);
  const reply = await ask(
    call("log", [...friction, "--assets", alternate, "--idempotency-key=alt-durable"]),
  );
  assert.equal(reply.error?.code, -32000, JSON.stringify(reply));
  refuses(reply, needsPython);
  assert.deepEqual(tree(dir), before);
  assert.equal(rows(), 0);
  assert.equal(existsSync(dir + "/.idempotency"), false);
  assert.equal(existsSync(dir + "/python-ran"), false);
});

await test("caller durability:on with daemon off runs local TS with barrier under AO_ALLOW_PYTHON=0", async (t) => {
  const { dir, rows } = await setup(t, "on");
  trapPython(dir);
  trace(dir);
  const cli = dir + "/engine/src/cli.ts";
  for (const [label, extraEnv, mode] of [
    ["no-daemon", { AO_NO_DAEMON: "1" }, "on"],
    ["mode-off", {}, "off"],
  ] as const) {
    writeFileSync(
      dir + "/assets.yaml",
      `preferences:\n  daemon:\n    mode: ${mode}\n    durability: on\n`,
    );
    const key = `local-${label}`;
    const input = JSON.stringify(log(key)) + "\n";
    const env = { ...process.env, ...extraEnv, AO_ALLOW_PYTHON: "0" };
    rmSync(dir + "/synced", { force: true });
    const first = spawnSync(process.execPath, [cli, "--rpc"], { input, env, encoding: "utf8" });
    assert.equal(first.status, 0, `${label}: ${first.stderr}`);
    assert.equal((JSON.parse(first.stdout) as Reply).result?.status, 0, first.stdout);
    assert.ok(existsSync(dir + "/synced"), `${label}: expected durable fsync barrier`);
    const second = spawnSync(process.execPath, [cli, "--rpc"], { input, env, encoding: "utf8" });
    assert.equal(second.status, 0, `${label} replay: ${second.stderr}`);
    assert.equal(second.stdout, first.stdout);
  }
  assert.equal(rows(), 2);
  assert.equal(existsSync(dir + "/python-ran"), false);
});

await test("AO_ALLOW_PYTHON=0 leaves no .idempotency/ on keyed log over a symlinked ledger", async (t) => {
  const { dir, ask, boot } = await setup(t, "on");
  trapPython(dir);
  process.env.AO_ALLOW_PYTHON = "0";
  const realLedger = dir + "/real-ledger.jsonl";
  writeFileSync(realLedger, "");
  symlinkSync(realLedger, dir + "/ledger.jsonl");
  await boot();
  const before = tree(dir);
  const reply = await ask(log("linked-k1"));
  assert.equal(reply.error?.code, -32000, JSON.stringify(reply));
  refuses(reply, needsPython);
  assert.equal(existsSync(dir + "/.idempotency"), false);
  assert.equal(existsSync(dir + "/python-ran"), false);
  assert.deepEqual(tree(dir), before);
});
