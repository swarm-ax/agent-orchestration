import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import process from "node:process";
import test from "node:test";

import {
  call,
  connecting,
  friction,
  log,
  needsPython,
  setup,
  trapPython,
  tree,
  type Reply,
} from "../tooling/daemon-durable.fixture.ts";
import { query } from "../tooling/daemon-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../tooling/process-timeout.fixture.ts";

const recovery = "action: restore storage access and retry with the same idempotency key";
const health = { jsonrpc: "2.0", id: 1, method: "daemon.health" };

/** Fails or kills on sync/open while marker files exist, and records ledger/receipt/dir fsyncs. */
const hook = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const dir = process.env.AO_TEST_DIR, sync = fs.fsyncSync, open = fs.openSync;
if (process.argv.includes("--rpc-worker")) {
  fs.appendFileSync(dir + "/worker-argv", JSON.stringify(process.argv.slice(2)) + "\\n");
}
fs.openSync = (p, ...rest) => {
  const s = String(p);
  if (s === dir + "/assets.yaml" && fs.existsSync(dir + "/assets-eio")) {
    fs.rmSync(dir + "/assets-eio", { force: true });
    throw Object.assign(new Error("EIO"), { code: "EIO" });
  }
  return open(p, ...rest);
};
fs.fsyncSync = (fd) => {
  const info = fs.fstatSync(fd);
  const ledger = fs.statSync(dir + "/ledger.jsonl", { throwIfNoEntry: false });
  const idemDir = fs.statSync(dir + "/.idempotency", { throwIfNoEntry: false });
  if (info.ino === ledger?.ino) {
    if (fs.existsSync(dir + "/kill")) process.kill(process.pid, "SIGKILL");
    if (fs.existsSync(dir + "/eio")) throw Object.assign(new Error("EIO"), { code: "EIO" });
    fs.appendFileSync(dir + "/synced", "ledger\\n");
  } else if (info.ino === idemDir?.ino) {
    fs.appendFileSync(dir + "/synced", "idem-dir\\n");
  } else if (info.isFile() && fs.existsSync(dir + "/.idempotency")) {
    for (const name of fs.readdirSync(dir + "/.idempotency")) {
      if (!name.endsWith(".json")) continue;
      const st = fs.statSync(dir + "/.idempotency/" + name, { throwIfNoEntry: false });
      if (st?.ino === info.ino) {
        if (fs.existsSync(dir + "/receipt-eio")) throw Object.assign(new Error("EIO"), { code: "EIO" });
        fs.appendFileSync(dir + "/synced", "receipt:" + name + "\\n");
        break;
      }
    }
  }
  return sync(fd);
};
syncBuiltinESMExports();`;

function refuses(reply: Reply, text: string) {
  assert.ok(reply.error?.message.includes(text) === true, JSON.stringify(reply));
}

function trace(dir: string) {
  process.env.AO_TEST_DIR = dir;
  process.env.NODE_OPTIONS = "--import=data:text/javascript," + encodeURIComponent(hook);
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
  const retried = await ask(log("kill"));
  assert.equal(retried.error, undefined, JSON.stringify(retried));
  assert.equal(retried.result?.status, 0, JSON.stringify(retried));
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
  // Keyed fast batch also gets promoted off -> on (kills !Array.isArray mutant).
  const batchFail = (await ask([log("batch-on")])) as unknown as Reply[];
  refuses(batchFail[0] ?? {}, recovery);
  rmSync(dir + "/eio");
  assert.equal((await ask(log("on"))).result?.status, 0);
  rmSync(dir + "/synced", { force: true });
  const batchOk = (await ask([log("batch-on")])) as unknown as Reply[];
  assert.equal(batchOk[0]?.result?.status, 0, JSON.stringify(batchOk));
  const batchSyncs = readFileSync(dir + "/synced", "utf8");
  assert.ok(batchSyncs.includes("ledger\n"), batchSyncs);
  assert.ok(batchSyncs.includes("receipt:"), batchSyncs);
  assert.ok(batchSyncs.includes("idem-dir\n"), batchSyncs);
  assert.equal(rows(), 2);
  // An edit back to off applies to the next call as well.
  rmSync(dir + "/synced");
  settings("off");
  assert.equal((await ask(log("on"))).result?.status, 0);
  assert.equal(existsSync(dir + "/synced"), false);
  assert.equal((await ask(health)).result?.pid, pid);
});

await test("slow-io TS worker enforces durable barrier on real launch line under AO_ALLOW_PYTHON=0", async (t) => {
  const { dir, settings, ask, boot } = await setup(t, "off");
  trapPython(dir);
  trace(dir);
  process.env.AO_ALLOW_PYTHON = "0";
  await boot();
  settings("on");
  const slowKeyed = call("land-check", [
    "--ref",
    "demo",
    "--risk",
    "low",
    "--idempotency-key=slow-ts-durable",
  ]);
  writeFileSync(dir + "/receipt-eio", "");
  refuses(await ask(slowKeyed), recovery);
  rmSync(dir + "/receipt-eio");
  rmSync(dir + "/synced", { force: true });
  const reply = await ask(slowKeyed);
  assert.equal(reply.error, undefined, JSON.stringify(reply));
  assert.ok(typeof reply.result?.status === "number", JSON.stringify(reply));
  const syncs = readFileSync(dir + "/synced", "utf8");
  assert.ok(syncs.includes("receipt:"), syncs);
  assert.ok(syncs.includes("idem-dir\n"), syncs);
  const argvLog = readFileSync(dir + "/worker-argv", "utf8");
  assert.ok(argvLog.includes('"--rpc-worker","--durable"'), argvLog);
  assert.equal(existsSync(dir + "/python-ran"), false);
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
      const mixed = [log("mix-ok"), { ...call("probe", ["--idempotency-key=two"]), id: 8 }];
      const mixedReply = (await ask(mixed)) as unknown as Reply[];
      assert.deepEqual(
        mixedReply.map((item) => item.error?.code),
        [-32000, -32000],
        JSON.stringify(mixedReply),
      );
      const mixSub = dir + "/mix-sub";
      mkdirSync(mixSub);
      const beforeMixCwd = tree(dir);
      const mixedCwdReply = (await ask([
        { ...log("mix-cwd"), cwd: dir },
        { ...call("probe", ["--idempotency-key=two-cwd"]), id: 8, cwd: mixSub },
      ])) as unknown as Reply[];
      assert.deepEqual(
        mixedCwdReply.map((item) => item.error?.code),
        [-32000, -32000],
        JSON.stringify(mixedCwdReply),
      );
      assert.deepEqual(tree(dir), beforeMixCwd);
      rmSync(mixSub, { recursive: true, force: true });
      const { id: _p, ...probeNotif } = call("probe", ["--idempotency-key=two-notif"]);
      const mixedNotifReply = (await ask([log("mix-notif"), probeNotif])) as unknown as Reply[];
      assert.equal(mixedNotifReply.length, 1, JSON.stringify(mixedNotifReply));
      assert.equal(mixedNotifReply[0]?.error?.code, -32000, JSON.stringify(mixedNotifReply));
      const { id: _, ...notification } = call("log", ["--nope", "--idempotency-key=k3"]);
      assert.equal(await remote(JSON.stringify(notification)), "");
      assert.equal((await ask({ ...health, method: "nope" })).error?.code, -32601);
      assert.deepEqual(tree(dir), before);

      settings("on", "  runtime:\n    slice_overrides:\n      probe: python\n");
      const beforePin = tree(dir);
      const pinMixed = (await ask(mixed)) as unknown as Reply[];
      assert.deepEqual(
        pinMixed.map((item) => item.error?.code),
        [-32000, -32000],
        JSON.stringify(pinMixed),
      );
      const pinNotif = (await ask([log("mix-pin-notif"), probeNotif])) as unknown as Reply[];
      assert.equal(pinNotif.length, 1, JSON.stringify(pinNotif));
      assert.equal(pinNotif[0]?.error?.code, -32000, JSON.stringify(pinNotif));
      assert.deepEqual(tree(dir), beforePin);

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
  const { dir, settings, ask, boot, rows } = await setup(t, "off");
  process.env.AO_ALLOW_PYTHON = "0";
  writeFileSync(dir + "/assets.yaml", "- a\n");
  await boot();
  assert.equal((await ask(health)).result?.ts_backend, true);
  const before = tree(dir);
  const rejected = await ask(log("during-failure"));
  assert.deepEqual(rejected.error, {
    code: -32000,
    message: `Cannot verify durability: ${dir}/assets.yaml: expected a top-level mapping; action: make its top level a YAML mapping and retry`,
  });
  // Without a key no barrier is asked for, but the engine settings are as unknown.
  const unkeyed = await ask(call("log", friction));
  assert.deepEqual(unkeyed.error, { code: -32000, message: needsPython });
  const asked = await ask(JSON.parse(query(7)));
  assert.deepEqual(asked.error, { code: -32000, message: needsPython });
  assert.equal(rows(), 0);
  assert.equal(existsSync(dir + "/.idempotency"), false);
  assert.deepEqual(tree(dir), before);
  settings("off");
  assert.equal((await ask(log("repaired"))).result?.status, 0);
  assert.equal(rows(), 1);
});

await test("R1: durability survives relative assets + subfolder cwd, one-shot EIO, and on->off flip", async (t) => {
  const { dir, settings, ask, boot, rows } = await setup(t, "off");
  trace(dir);
  await boot();
  settings("on");
  const sub = dir + "/sub";
  mkdirSync(sub);

  // (a) Relative AGENT_ORCHESTRATION_ASSETS in caller cwd + request cwd in subfolder (TS + Python paths).
  const prevCwd = process.cwd();
  const prevAssets = process.env.AGENT_ORCHESTRATION_ASSETS;
  process.chdir(dir);
  process.env.AGENT_ORCHESTRATION_ASSETS = "assets.yaml";
  try {
    rmSync(dir + "/synced", { force: true });
    const relReq = { ...log("rel-a"), cwd: sub };
    const relReply = await ask(relReq);
    assert.equal(relReply.result?.status, 0, JSON.stringify(relReply));
    const relSyncs = readFileSync(dir + "/synced", "utf8");
    assert.ok(relSyncs.includes("ledger\n"), relSyncs);
    assert.ok(relSyncs.includes("receipt:"), relSyncs);
    assert.ok(relSyncs.includes("idem-dir\n"), relSyncs);
  } finally {
    process.chdir(prevCwd);
    process.env.AGENT_ORCHESTRATION_ASSETS = prevAssets;
  }

  // (b) One-shot EIO on openSync of global assets fails closed before write and is never cached.
  settings("on", "# trigger stat change\n");
  writeFileSync(dir + "/assets-eio", "");
  const eioReply = await ask(log("eio-assets"));
  assert.equal(eioReply.error?.code, -32000, JSON.stringify(eioReply));
  assert.ok(
    eioReply.error.message.endsWith(
      "could not read the file; action: restore read access to it and retry",
    ),
    JSON.stringify(eioReply),
  );
  assert.equal(rows(), 1);
  rmSync(dir + "/synced", { force: true });
  const afterEio = await ask(log("eio-assets"));
  assert.equal(afterEio.result?.status, 0, JSON.stringify(afterEio));
  assert.equal(rows(), 2);
  const afterSyncs = readFileSync(dir + "/synced", "utf8");
  assert.ok(afterSyncs.includes("receipt:"), afterSyncs);
  assert.ok(afterSyncs.includes("idem-dir\n"), afterSyncs);

  // (c) Real --rpc CLI with AO_ALLOW_PYTHON=0 flipping on -> off while sending daemon.hello.
  settings("on");
  rmSync(dir + "/synced", { force: true });
  const flipHook = `import fs from "node:fs";
import net from "node:net";
const write = net.Socket.prototype.write;
let flipped = false;
net.Socket.prototype.write = function(chunk, ...rest) {
  if (!flipped && String(chunk).includes("daemon.hello")) {
    flipped = true;
    fs.writeFileSync(${JSON.stringify(dir + "/assets.yaml")}, "preferences:\\n  daemon:\\n    mode: on\\n    durability: off\\n");
  }
  return write.call(this, chunk, ...rest);
};`;
  const cliRes = spawnSync(process.execPath, [dir + "/engine/src/cli.ts", "--rpc"], {
    input: JSON.stringify(log("flip-on-off")) + "\n",
    env: {
      ...process.env,
      AO_ALLOW_PYTHON: "0",
      NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(flipHook),
    },
    encoding: "utf8",
  });
  assert.equal(cliRes.status, 0, cliRes.stderr);
  assert.equal((JSON.parse(cliRes.stdout) as Reply).result?.status, 0, cliRes.stdout);
  const flipSyncs = readFileSync(dir + "/synced", "utf8");
  assert.ok(flipSyncs.includes("ledger\n"), flipSyncs);
  assert.ok(flipSyncs.includes("receipt:"), flipSyncs);
  assert.ok(flipSyncs.includes("idem-dir\n"), flipSyncs);
  assert.equal(rows(), 3);
});

await test("a durable TypeScript daemon does not guess an interpreter it cannot identify", async (t) => {
  const { dir, ask, boot, rows } = await setup(t, "on");
  const emptyBin = dir + "/no-python";
  mkdirSync(emptyBin);
  process.env.PATH = emptyBin;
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
  for (const durability of ["on", "off"] as const) {
    for (const [label, extraEnv, mode] of [
      ["no-daemon", { AO_NO_DAEMON: "1" }, "on"],
      ["mode-off", {}, "off"],
    ] as const) {
      writeFileSync(
        dir + "/assets.yaml",
        `preferences:\n  daemon:\n    mode: ${mode}\n    durability: ${durability}\n`,
      );
      const input = JSON.stringify(log(`local-${durability}-${label}`)) + "\n";
      const env = { ...process.env, ...extraEnv, AO_ALLOW_PYTHON: "0" };
      rmSync(dir + "/synced", { force: true });
      const first = spawnSync(process.execPath, [cli, "--rpc"], { input, env, encoding: "utf8" });
      assert.equal(first.status, 0, `${durability}/${label}: ${first.stderr}`);
      assert.equal((JSON.parse(first.stdout) as Reply).result?.status, 0, first.stdout);
      const syncs = existsSync(dir + "/synced") ? readFileSync(dir + "/synced", "utf8") : "";
      assert.equal(
        syncs.includes("receipt:"),
        durability === "on",
        `${durability}/${label}: ${syncs}`,
      );
      assert.equal(
        syncs.includes("idem-dir\n"),
        durability === "on",
        `${durability}/${label}: ${syncs}`,
      );
      const second = spawnSync(process.execPath, [cli, "--rpc"], { input, env, encoding: "utf8" });
      assert.equal(second.status, 0, `${durability}/${label} replay: ${second.stderr}`);
      assert.equal(second.stdout, first.stdout);
    }
  }
  assert.equal(rows(), 4);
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

const MIB = 1024 * 1024;
const faults: [string, (path: string) => void, string][] = [
  [
    "a list at the root",
    (path) => writeFileSync(path, "- a\n"),
    "expected a top-level mapping; action: make its top level a YAML mapping and retry",
  ],
  [
    "more than 1 MiB",
    (path) => writeFileSync(path, "preferences: {}\n#".padEnd(MIB + 1, "x")),
    "1048577 bytes exceed the 1 MiB limit; action: reduce it to at most 1 MiB and retry",
  ],
  [
    "other bytes than UTF-8",
    (path) => writeFileSync(path, Buffer.from("preferences: {} # \xe9\n", "latin1")),
    "not valid UTF-8; action: save it as UTF-8 and retry",
  ],
  [
    "an unknown durability",
    (path) => writeFileSync(path, "preferences:\n  daemon:\n    durability: maybe\n"),
    "invalid preferences.daemon.durability; action: set preferences.daemon.durability to off or on and retry",
  ],
  [
    "a directory",
    (path) => mkdirSync(path),
    "not a regular file; action: replace it with a regular YAML file and retry",
  ],
  [
    "a file without read access",
    (path) => writeFileSync(path, "preferences: {}\n", { mode: 0 }),
    "could not read the file; action: restore read access to it and retry",
  ],
];

await test("each unreadable durability names its cause and its edit, in the client and in the daemon", async (t) => {
  const { dir, settings, ask, boot, rows } = await setup(t, "off");
  const path = dir + "/assets.yaml";
  const drop = () => rmSync(path, { recursive: true, force: true });
  await boot();
  for (const [at, [name, damage, text]] of faults.entries()) {
    const expected = {
      code: -32000,
      message: `Cannot verify durability: ${path}: ${text}`,
    };
    const repair = () => {
      drop();
      settings("off");
    };
    drop();
    damage(path);
    // The client read the fault. The repair before its hello arrives must not hide it.
    const early = await ask(log("early-" + at), connecting(repair));
    assert.deepEqual(early.error, expected, "client: " + name);
    // The client read `off`, and the daemon meets the fault.
    const late = await ask(
      log("late-" + at),
      connecting(() => {
        drop();
        damage(path);
      }),
    );
    assert.deepEqual(late.error, expected, "daemon: " + name);
    repair();
    assert.equal(rows(), 0, name);
    assert.equal(existsSync(dir + "/.idempotency"), false, name);
  }
  // Exactly 1 MiB is still read.
  const text = "preferences:\n  daemon:\n    mode: on\n    durability: off\n#";
  writeFileSync(path, text.padEnd(MIB, "x"));
  const full = await ask(log("full"));
  assert.ok(full.error?.message.startsWith("Cannot verify durability") !== true);
  settings("off");
  assert.equal((await ask(log("repaired"))).result?.status, 0);
});

await test("an unkeyed call reads assets above 1 MiB without Python, as before", async (t) => {
  const { dir, ask, boot } = await setup(t, "off");
  trapPython(dir);
  process.env.AO_ALLOW_PYTHON = "0";
  await boot();
  const text = "preferences:\n  daemon:\n    mode: on\n#";
  writeFileSync(dir + "/assets.yaml", text.padEnd(MIB + 1, "x"));
  assert.equal((await ask(JSON.parse(query(7)))).result?.status, 0);
  assert.equal(existsSync(dir + "/python-ran"), false);
});

await test("a hello with an invalid durable field blames the protocol and not the YAML", async (t) => {
  const { ask, boot, rows } = await setup(t, "off");
  await boot();
  const invalid =
    "Cannot verify durability: invalid durable field in daemon.hello; action: send durable as on or off, or as error with a durable_error text, and retry";
  for (const value of ["bogus", "ON", "", true, null, 1, ["on"], "error"]) {
    const edit = (hello: Record<string, unknown>) => {
      assert.equal(hello.durable, "off", "the client declares what it read");
      hello.durable = value;
    };
    const reply = await ask(
      log("protocol"),
      connecting(() => undefined, edit),
    );
    assert.deepEqual(reply.error, { code: -32000, message: invalid }, JSON.stringify(value));
  }
  assert.equal(rows(), 0);
  const old = (hello: Record<string, unknown>) => delete hello.durable;
  const reply = await ask(
    log("protocol"),
    connecting(() => undefined, old),
  );
  assert.equal(reply.result?.status, 0, "a hello without the field is not invalid");
});
