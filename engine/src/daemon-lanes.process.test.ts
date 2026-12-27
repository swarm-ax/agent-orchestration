import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type AddressInfo } from "node:net";
import process from "node:process";
import test from "node:test";

import { client, isolate } from "../tooling/daemon-fixture.ts";
import { checkoutIdentity } from "./daemon-client.ts";
import { LanePool } from "./daemon-lanes.ts";

const fakeBridge = `import json, os, signal, socket, subprocess, sys, time

def _terminate_own_group(number, frame):
    if hasattr(os, "killpg") and os.getpgrp() == os.getpid():
        signal.signal(number, signal.SIG_IGN)
        try:
            os.killpg(os.getpid(), signal.SIGKILL)
        except OSError:
            pass
    os._exit(128 + number)

def notify(port, payload):
    with socket.create_connection(("127.0.0.1", int(port)), timeout=5) as sock:
        sock.sendall((json.dumps(payload) + "\\n").encode("utf-8"))

def handle(req):
    if isinstance(req, list):
        replies = [r for item in req if (r := handle(item)) is not None]
        return replies or None
    if not isinstance(req, dict) or req.get("jsonrpc") != "2.0":
        return {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid Request"}}
    method = req.get("method")
    params = req.get("params") or {}
    cmd = params.get("command")
    argv = params.get("argv") or []
    rid = req.get("id")
    if method not in ("query", "mutate"):
        res = {"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": "Method not found"}}
    elif cmd == "land-check":
        if "--ignore-sigterm" in argv:
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
        child_pid = None
        if "--spawn-child" in argv:
            child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
            child_pid = child.pid
        if "--ready-port" in argv:
            port = argv[argv.index("--ready-port") + 1]
            notify(port, {"pid": os.getpid(), "child_pid": child_pid, "id": rid})
        if "--sleep" in argv:
            time.sleep(float(argv[argv.index("--sleep") + 1]))
        res = {"jsonrpc": "2.0", "id": rid, "result": {"status": 0, "stdout": f"pid={os.getpid()}", "stderr": ""}}
    else:
        res = {"jsonrpc": "2.0", "id": rid, "result": {"status": 0, "stdout": f"fast:{cmd}:{os.getpid()}", "stderr": ""}}
    return res if "id" in req else None

if sys.argv[1:2] == ["--serve"]:
    if hasattr(os, "getpgrp") and os.getpgrp() == os.getpid():
        signal.signal(signal.SIGTERM, _terminate_own_group)
    durable = sys.argv[2:] == ["--durable"]
    for line in sys.stdin.buffer:
        if durable:
            count, first = line.split(b"\\t", 1)
            batch = [first] + [sys.stdin.buffer.readline() for _ in range(int(count) - 1)]
        else:
            batch = [line]
        for entry in batch:
            _, raw = entry.split(b"\\t", 1)
            reply = handle(json.loads(raw.decode("utf-8")))
            print("" if reply is None else json.dumps(reply, separators=(",", ":")), flush=True)
`;

function setupFake(t: test.TestContext) {
  const ctx = isolate(t);
  writeFileSync(
    ctx.dir + "/assets.yaml",
    "preferences:\n  daemon:\n    mode: on\n    idle_exit_seconds: 60\n",
  );
  writeFileSync(ctx.dir + "/engine/bridge.py", fakeBridge);
  return ctx;
}

type ReadyEvent = { pid: number; child_pid: number | null; id: unknown };

async function startReadyServer(t: test.TestContext): Promise<{
  port: number;
  next: () => Promise<ReadyEvent>;
}> {
  const events: ReadyEvent[] = [];
  const waiters: ((event: ReadyEvent) => void)[] = [];
  const server = createServer((socket) => {
    let data = "";
    socket.on("data", (chunk) => {
      data += String(chunk);
      const newline = data.indexOf("\n");
      if (newline < 0) return;
      const event = JSON.parse(data.slice(0, newline)) as ReadyEvent;
      data = data.slice(newline + 1);
      const waiter = waiters.shift();
      if (waiter !== undefined) waiter(event);
      else events.push(event);
      socket.end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return {
    port: (server.address() as AddressInfo).port,
    next() {
      const existing = events.shift();
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise<ReadyEvent>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for ready")), 5000);
        waiters.push((event) => {
          clearTimeout(timer);
          resolve(event);
        });
      });
    },
  };
}

async function waitAliveGone(pid: number): Promise<void> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`expected pid ${pid} to have exited`);
}

await test("invalid AO_LANE2_MAX_WORKERS and AO_LANE2_TIMEOUT_MS fail fast with action lines", (t) => {
  const { cli } = setupFake(t);
  const badWorkers = spawnSync(process.execPath, [cli, "daemon", "--foreground"], {
    env: { ...process.env, AO_LANE2_MAX_WORKERS: "0" },
    encoding: "utf8",
  });
  assert.notEqual(badWorkers.status, 0);
  assert.ok(badWorkers.stderr.includes("action: set AO_LANE2_MAX_WORKERS"), badWorkers.stderr);
  const badTimeout = spawnSync(process.execPath, [cli, "daemon", "--foreground"], {
    env: { ...process.env, AO_LANE2_TIMEOUT_MS: "500" },
    encoding: "utf8",
  });
  assert.notEqual(badTimeout.status, 0);
  assert.ok(badTimeout.stderr.includes("action: set AO_LANE2_TIMEOUT_MS"), badTimeout.stderr);
});

await test("real bridge.py --serve reaps grandchildren when signaled as its own process-group leader", async (t) => {
  const ready = await startReadyServer(t);
  const { dir } = isolate(t);
  const fakeOrch = `import json, os, socket, subprocess, sys, time
class _D:
    def __init__(self):
        self.core = type("C", (), {"_assets": type("A", (), {})(), "_ledger": type("L", (), {})()})()
    def caller(self, _ctx):
        import contextlib
        return contextlib.nullcontext()
    def dispatch(self, req):
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
        with socket.create_connection(("127.0.0.1", ${ready.port}), timeout=5) as sock:
            sock.sendall((json.dumps({"pid": os.getpid(), "child_pid": child.pid, "id": req.get("id")}) + "\\n").encode("utf-8"))
        time.sleep(30)
_implementation = type("I", (), {"command_dispatcher": staticmethod(_D)})()
`;
  writeFileSync(dir + "/skills/agent-orchestration/scripts/orch.py", fakeOrch);
  const bridge = spawn("python3", ["-I", dir + "/engine/bridge.py", "--serve"], {
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => {
    if (bridge.exitCode === null && bridge.signalCode === null) bridge.kill("SIGKILL");
  });
  bridge.stdin.write(
    "null\t" +
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "mutate",
        params: { command: "land-check" },
      }) +
      "\n",
  );
  const event = await ready.next();
  assert.ok(event.child_pid !== null && event.child_pid > 0);
  const exited = once(bridge, "exit", { signal: AbortSignal.timeout(5000) });
  bridge.kill("SIGTERM");
  await exited;
  assert.ok(bridge.pid !== undefined);
  await waitAliveGone(bridge.pid);
  await waitAliveGone(event.child_pid);
});

await test("real bridge.py enforces query vs mutate permissions for land-check", async (t) => {
  const { dir, start } = isolate(t);
  writeFileSync(
    dir + "/assets.yaml",
    "preferences:\n  daemon:\n    mode: on\n    idle_exit_seconds: 60\n",
  );
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  const { remote } = await client(dir);
  const denied = await remote(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 40,
      method: "query",
      params: {
        command: "land-check",
        argv: ["--ref", "PR-1", "--risk", "low", "--available", "codex:gpt-6.2-sol"],
      },
    }),
    undefined,
    10_000,
  );
  assert.ok(
    (denied ?? "").includes("-32602") &&
      (denied ?? "").includes("Use mutate for commands that can write state"),
    denied,
  );
});

await test("Lane 2 readiness-verified overlap leaves Lane 0/1 unblocked and preserves raw ids", async (t) => {
  const { dir, start } = setupFake(t);
  const ready = await startReadyServer(t);
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  const { remote } = await client(dir);

  const healthBefore = JSON.parse(
    (await remote('{"jsonrpc":"2.0","id":1,"method":"daemon.health"}')) ?? "{}",
  ) as { result: { lane2_workers: number } };
  assert.equal(healthBefore.result.lane2_workers, 0);

  const qFast = await remote(
    '{"jsonrpc":"2.0","id":2,"method":"query","params":{"command":"severity"}}',
  );
  const mFast = await remote(
    '{"jsonrpc":"2.0","id":3,"method":"mutate","params":{"command":"log","argv":["--idempotency-key","k1"]}}',
  );
  assert.ok((qFast ?? "").includes("fast:severity"), qFast);
  assert.ok((mFast ?? "").includes("fast:log"), mFast);
  const healthAfterFast = JSON.parse(
    (await remote('{"jsonrpc":"2.0","id":4,"method":"daemon.health"}')) ?? "{}",
  ) as { result: { lane2_workers: number } };
  assert.equal(healthAfterFast.result.lane2_workers, 0);

  const slowPromise = remote(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      method: "mutate",
      params: {
        command: "land-check",
        argv: ["--ready-port", String(ready.port), "--sleep", "2"],
      },
    }),
    undefined,
    10_000,
  );
  const entered = await ready.next();
  assert.equal(entered.id, 5);
  const fastStart = performance.now();
  const [concurrentQ, concurrentM] = await Promise.all([
    remote('{"jsonrpc":"2.0","id":6,"method":"query","params":{"command":"severity"}}'),
    remote(
      '{"jsonrpc":"2.0","id":7,"method":"mutate","params":{"command":"log","argv":["--idempotency-key","k2"]}}',
    ),
  ]);
  const fastElapsed = performance.now() - fastStart;
  assert.ok(fastElapsed < 500, `Lane 0/1 blocked by Lane 2: ${fastElapsed}ms`);
  assert.ok((concurrentQ ?? "").includes("fast:severity"), concurrentQ);
  assert.ok((concurrentM ?? "").includes("fast:log"), concurrentM);
  assert.ok(((await slowPromise) ?? "").includes('"status":0'));

  const mixed = await remote(
    '[{"jsonrpc":"2.0","id":90071992547409931234,"method":"mutate","params":{"command":"land-check"}},' +
      '{"jsonrpc":"2.0","id":2,"method":"query","params":{"command":"severity"}},' +
      '{"jsonrpc":"2.0","method":"mutate","params":{"command":"land-check"}}]',
  );
  assert.ok(mixed !== undefined);
  assert.ok(mixed.includes('"id":90071992547409931234,"result":'), mixed);
  assert.ok(mixed.includes('"id":2,"result":'), mixed);
  assert.equal((JSON.parse(mixed) as unknown[]).length, 2);
});

await test("timed-out Lane 2 worker reaps grandchild and respawns cleanly", async (t) => {
  const { dir, start } = setupFake(t);
  const ready = await startReadyServer(t);
  process.env.AO_LANE2_MAX_WORKERS = "1";
  process.env.AO_LANE2_TIMEOUT_MS = "1000";
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  const { remote } = await client(dir);

  const timedOutPromise = remote(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 10,
      method: "mutate",
      params: {
        command: "land-check",
        argv: ["--ready-port", String(ready.port), "--spawn-child", "--sleep", "10"],
      },
    }),
    undefined,
    10_000,
  );
  const entered = await ready.next();
  assert.ok(entered.child_pid !== null && entered.child_pid > 0);
  const timedOut = await timedOutPromise;
  assert.ok(
    (timedOut ?? "").includes('"code":-32000,"message":"Lane 2 request timed out"'),
    timedOut,
  );
  await waitAliveGone(entered.pid);
  await waitAliveGone(entered.child_pid);

  const recovered = await remote(
    '{"jsonrpc":"2.0","id":11,"method":"mutate","params":{"command":"land-check"}}',
    undefined,
    10_000,
  );
  const parsed = JSON.parse(recovered ?? "{}") as { result?: { stdout?: string } };
  const stdout = parsed.result?.stdout ?? "";
  assert.ok(stdout.startsWith("pid="), recovered);
  assert.notEqual(Number(stdout.slice(4)), entered.pid);
});

await test("SIGTERM-ignoring Lane 2 worker hits SIGKILL fallback without exceeding maxWorkers", async (t) => {
  const { dir, start } = setupFake(t);
  const ready = await startReadyServer(t);
  process.env.AO_LANE2_MAX_WORKERS = "1";
  process.env.AO_LANE2_TIMEOUT_MS = "1000";
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  const { remote } = await client(dir);

  const firstPromise = remote(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 21,
      method: "mutate",
      params: {
        command: "land-check",
        argv: ["--ready-port", String(ready.port), "--ignore-sigterm", "--sleep", "10"],
      },
    }),
    undefined,
    10_000,
  );
  const firstReady = await ready.next();
  await new Promise((resolve) => setTimeout(resolve, 500));
  const secondPromise = remote(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 22,
      method: "mutate",
      params: { command: "land-check", argv: ["--ready-port", String(ready.port)] },
    }),
    undefined,
    10_000,
  );
  const secondReady = await ready.next();
  assert.throws(() => process.kill(firstReady.pid, 0), { code: "ESRCH" });
  assert.notEqual(secondReady.pid, firstReady.pid);
  assert.ok(((await firstPromise) ?? "").includes("Lane 2 request timed out"));
  assert.ok(((await secondPromise) ?? "").includes(`pid=${secondReady.pid}`));
});

await test("externally killed idle Lane 2 worker is evicted and replaced when maxWorkers is 1", async (t) => {
  const { dir, start } = setupFake(t);
  process.env.AO_LANE2_MAX_WORKERS = "1";
  process.env.AO_LANE2_TIMEOUT_MS = "5000";
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  const { remote } = await client(dir);

  const first = JSON.parse(
    (await remote(
      '{"jsonrpc":"2.0","id":31,"method":"mutate","params":{"command":"land-check"}}',
    )) ?? "{}",
  ) as { result?: { stdout?: string } };
  assert.ok((first.result?.stdout ?? "").startsWith("pid="), JSON.stringify(first));
  const idlePid = Number((first.result?.stdout ?? "").slice(4));
  process.kill(idlePid, "SIGKILL");
  await waitAliveGone(idlePid);

  const second = JSON.parse(
    (await remote(
      '{"jsonrpc":"2.0","id":32,"method":"mutate","params":{"command":"land-check"}}',
    )) ?? "{}",
  ) as { result?: { stdout?: string } };
  assert.ok((second.result?.stdout ?? "").startsWith("pid="), JSON.stringify(second));
  const nextPid = Number((second.result?.stdout ?? "").slice(4));
  assert.notEqual(nextPid, idlePid);
});

await test("saturation rejects malformed id, returns Server busy, and SIGTERM stops active Lane 2 worker and grandchild", async (t) => {
  const { dir, start } = setupFake(t);
  const ready = await startReadyServer(t);
  process.env.AO_LANE2_MAX_WORKERS = "1";
  process.env.AO_LANE2_TIMEOUT_MS = "10000";
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  const { remote } = await client(dir);

  const firstPromise = remote(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 100,
      method: "mutate",
      params: {
        command: "land-check",
        argv: ["--ready-port", String(ready.port), "--spawn-child", "--sleep", "10"],
      },
    }),
    undefined,
    15_000,
  );
  const entered = await ready.next();
  assert.ok(entered.child_pid !== null && entered.child_pid > 0);

  const queuedAndOverflow = Array.from({ length: 18 }, (_, i) =>
    remote(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 101 + i,
        method: "mutate",
        params: { command: "land-check", argv: ["--sleep", "10"] },
      }),
      undefined,
      15_000,
    ),
  );
  const identity = checkoutIdentity(dir + "/engine");
  const malformedReply = await new Promise<string>((resolve, reject) => {
    const sock = createConnection(dir + "/ao/d.sock");
    let buf = "";
    let lines = 0;
    sock.on("error", reject);
    sock.on("data", (chunk) => {
      buf += String(chunk);
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        lines++;
        if (lines === 2) {
          sock.end();
          resolve(line);
          return;
        }
        nl = buf.indexOf("\n");
      }
    });
    const hello = JSON.stringify({ jsonrpc: "2.0", id: 0, method: "daemon.hello", ...identity });
    const bad =
      '{"jsonrpc":"2.0","id":true,"method":"mutate","params":{"command":"board","argv":["--reconcile"]}}';
    sock.write(hello + "\n" + bad + "\n");
  });
  assert.equal(
    malformedReply,
    '{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid Request"}}',
  );

  const exited = once(child, "exit", { signal: AbortSignal.timeout(10_000) });
  child.kill("SIGTERM");
  await exited;
  const allReplies = await Promise.all([firstPromise, ...queuedAndOverflow]);
  const busyCount = allReplies.filter((r) => r?.includes("Server busy") === true).length;
  assert.ok(busyCount >= 2, `expected >= 2 Server busy replies, got ${busyCount}`);
  for (const reply of allReplies) {
    assert.ok(
      reply === undefined ||
        reply.includes("Server busy") ||
        reply.includes("Server shutting down"),
      `unexpected reply: ${String(reply)}`,
    );
  }
  await waitAliveGone(entered.pid);
  await waitAliveGone(entered.child_pid);
});

await test("missing python3 spawn ENOENT does not trigger an unhandled rejection", async () => {
  const prevPath = process.env.PATH;
  process.env.PATH = "/nonexistent-ao-bin";
  const pool = new LanePool({ maxWorkers: 1, timeoutMs: 5000, durable: false });
  try {
    const req = { jsonrpc: "2.0", id: 1, method: "mutate", params: { command: "board" } };
    const reply = await pool.dispatch("null\t" + JSON.stringify(req), req);
    assert.ok(reply.includes("Lane 2 worker exited"), reply);
    await pool.close();
  } finally {
    process.env.PATH = prevPath;
  }
});

function startBackendDaemon(t: test.TestContext, dir: string, backend: "python" | "ts") {
  const code = `import { daemon } from ${JSON.stringify(dir + "/engine/src/daemon.ts")}; process.exitCode = await daemon("60", undefined, ${JSON.stringify(backend)});`;
  const child = Object.assign(
    spawn(process.execPath, ["--input-type=module", "-e", code], {
      stdio: ["ignore", "pipe", "pipe"],
    }),
    { errors: "" },
  );
  child.stderr.on("data", (chunk) => {
    child.errors += String(chunk);
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close", { signal: AbortSignal.timeout(10000) });
      child.kill();
      await closed;
    }
  });
  return child;
}

await test("F1: durable daemon with TS selector keeps slow batch member in Lane 2 without stalling concurrent fast queries", async (t) => {
  const { dir } = setupFake(t);
  cpSync("contracts", dir + "/engine/contracts", { recursive: true });
  writeFileSync(
    dir + "/assets.yaml",
    "preferences:\n  daemon:\n    mode: on\n    idle_exit_seconds: 60\n    durability: on\n",
  );
  const ready = await startReadyServer(t);
  const child = startBackendDaemon(t, dir, "ts");
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  const { remote } = await client(dir);

  const health = JSON.parse(
    (await remote('{"jsonrpc":"2.0","id":1,"method":"daemon.health"}')) ?? "{}",
  ) as { result?: { pid?: number; worker_pid?: number } };
  assert.notEqual(health.result?.worker_pid, child.pid);

  const batchPromise = remote(
    JSON.stringify([
      {
        jsonrpc: "2.0",
        id: 2,
        method: "mutate",
        params: {
          command: "land-check",
          argv: ["--ready-port", String(ready.port), "--sleep", "2"],
        },
      },
      { jsonrpc: "2.0", id: 3, method: "query", params: { command: "severity" } },
    ]),
    undefined,
    10_000,
  );
  const entered = await ready.next();
  assert.equal(entered.id, 2);

  const fastStart = performance.now();
  const concurrent = await remote(
    '{"jsonrpc":"2.0","id":4,"method":"query","params":{"command":"severity"}}',
    undefined,
    5_000,
  );
  const fastElapsed = performance.now() - fastStart;
  assert.ok(
    fastElapsed < 1000,
    `fast query stalled by durable slow batch member: ${fastElapsed}ms`,
  );
  assert.ok((concurrent ?? "").includes("fast:severity"), String(concurrent));

  const batchReply = await batchPromise;
  assert.ok((batchReply ?? "").includes('"id":2') && (batchReply ?? "").includes('"id":3'));
});

await test("F4/F7: TS daemon preserves mixed-cwd splits, zero-effect whole-batch defer, slow/fast isolation, and Python fallback reuse", async (t) => {
  const { dir } = isolate(t);
  cpSync("contracts", dir + "/engine/contracts", { recursive: true });
  writeFileSync(
    dir + "/assets.yaml",
    "preferences:\n  daemon:\n    mode: on\n    idle_exit_seconds: 60\n",
  );
  const cwdA = dir + "/cwd-a";
  const cwdB = dir + "/cwd-b";
  mkdirSync(cwdA, { recursive: true });
  mkdirSync(cwdB, { recursive: true });
  const ledger = dir + "/batch-ledger.jsonl";
  const stateDir = dir + "/state-home";
  mkdirSync(stateDir, { recursive: true });
  process.env.XDG_STATE_HOME = stateDir;
  process.env.AO_LANE2_MAX_WORKERS = "2";
  const writeLog = dir + "/python-writes.log";
  const ready = await startReadyServer(t);

  const probeBridge = `import json, os, pathlib, socket, sys, time

def notify(port, payload):
    with socket.create_connection(("127.0.0.1", int(port)), timeout=5) as sock:
        sock.sendall((json.dumps(payload) + "\\n").encode("utf-8"))

def handle(req, cwd):
    if isinstance(req, list):
        pre_ledger = os.path.exists(${JSON.stringify(ledger)})
        pre_idem = os.path.exists(${JSON.stringify(stateDir + "/agent-orchestration/.idempotency")})
        with open(${JSON.stringify(writeLog)}, "a") as out:
            out.write(json.dumps({"kind": "batch", "len": len(req), "pre_ledger": pre_ledger, "pre_idem": pre_idem}) + "\\n")
        return [handle(item, cwd) for item in req]
    params = req.get("params") or {}
    cmd = params.get("command")
    argv = params.get("argv") or []
    rid = req.get("id")
    if cmd == "land-check":
        if "--ready-port" in argv:
            notify(argv[argv.index("--ready-port") + 1], {"pid": os.getpid(), "child_pid": None, "id": rid})
        if "--sleep" in argv:
            time.sleep(float(argv[argv.index("--sleep") + 1]))
    if req.get("method") == "mutate":
        with open(${JSON.stringify(writeLog)}, "a") as out:
            out.write(json.dumps({"kind": "item", "id": rid, "cmd": cmd, "cwd": cwd, "pid": os.getpid()}) + "\\n")
    return {"jsonrpc": "2.0", "id": rid, "result": {"status": 0, "stdout": f"py:{os.getpid()}:{cmd}:{cwd}", "stderr": ""}}

for line in sys.stdin.buffer:
    raw_ctx, raw_req = line.split(b"\\t", 1)
    ctx = json.loads(raw_ctx.decode("utf-8"))
    cwd = ctx.get("cwd") if isinstance(ctx, dict) else None
    reply = handle(json.loads(raw_req.decode("utf-8")), cwd)
    print(json.dumps(reply, separators=(",", ":")), flush=True)
`;
  writeFileSync(dir + "/engine/bridge.py", probeBridge);

  const child = startBackendDaemon(t, dir, "ts");
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  const { remote } = await client(dir);

  // Confirm TS primary is active (in-process).
  const health = JSON.parse(
    (await remote('{"jsonrpc":"2.0","id":1,"method":"daemon.health"}')) ?? "{}",
  ) as { result?: { pid?: number; worker_pid?: number } };
  assert.equal(health.result?.worker_pid, child.pid);

  // F4a: Valid mutation batch with distinct per-call cwd must split and preserve each cwd.
  const mixedCwd = await remote(
    JSON.stringify([
      {
        jsonrpc: "2.0",
        id: 10,
        method: "mutate",
        cwd: cwdA,
        params: { command: "decide", argv: ["--idempotency-key=k-a"] },
      },
      {
        jsonrpc: "2.0",
        id: 11,
        method: "mutate",
        cwd: cwdB,
        params: { command: "decide", argv: ["--idempotency-key=k-b"] },
      },
    ]),
    undefined,
    10_000,
  );
  assert.ok(mixedCwd !== undefined, "mixed-cwd mutation batch returned undefined");
  const mixedReplies = JSON.parse(mixedCwd) as { id: number; result?: { stdout: string } }[];
  assert.equal(mixedReplies.length, 2);
  assert.equal(mixedReplies[0]?.result?.stdout.includes(cwdA), true, mixedCwd);
  assert.equal(mixedReplies[1]?.result?.stdout.includes(cwdB), true, mixedCwd);

  // F4b: Same-cwd mutation batch containing a TS-supported keyed mutation + deferred mutation
  // must defer the whole list BEFORE any TS write or idempotency receipt.
  const wholeBatch = await remote(
    JSON.stringify([
      {
        jsonrpc: "2.0",
        id: 12,
        method: "mutate",
        params: {
          command: "log",
          argv: ["--ledger", ledger, "--friction", "batch-test", "--idempotency-key=k-whole-batch"],
        },
      },
      {
        jsonrpc: "2.0",
        id: 13,
        method: "mutate",
        params: { command: "decide", argv: ["--idempotency-key=k-whole-2"] },
      },
    ]),
    undefined,
    10_000,
  );
  assert.ok(
    wholeBatch !== undefined && wholeBatch.includes('"id":12') && wholeBatch.includes('"id":13'),
    String(wholeBatch),
  );
  const logged = readFileSync(writeLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const batchRecord = logged.find((entry) => entry.kind === "batch");
  assert.deepEqual(batchRecord, { kind: "batch", len: 2, pre_ledger: false, pre_idem: false });
  assert.equal(logged.filter((entry) => entry.kind === "item" && entry.id === 12).length, 1);

  // F4c: Batch with a slow member and a fast member does not stall a concurrent fast query.
  const slowBatch = remote(
    JSON.stringify([
      {
        jsonrpc: "2.0",
        id: 14,
        method: "mutate",
        params: {
          command: "land-check",
          argv: ["--ready-port", String(ready.port), "--sleep", "2", "--idempotency-key=k-slow"],
        },
      },
      { jsonrpc: "2.0", id: 15, method: "query", params: { command: "severity" } },
    ]),
    undefined,
    10_000,
  );
  const entered = await ready.next();
  assert.equal(entered.id, 14);
  const fastStart = performance.now();
  const fastReply = await remote(
    '{"jsonrpc":"2.0","id":16,"method":"query","params":{"command":"severity"}}',
    undefined,
    5_000,
  );
  assert.ok(performance.now() - fastStart < 1000, "concurrent fast query stalled by slow batch");
  assert.ok((fastReply ?? "").includes('"status":0'), String(fastReply));
  assert.ok(((await slowBatch) ?? "").includes('"id":15'));

  // F7: Several consecutive requests explicitly deferring to Python reuse the same Python worker PID.
  const pids = new Set<string>();
  for (const id of [20, 21, 22]) {
    const reply = await remote(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "mutate",
        params: { command: "probe", argv: [`--idempotency-key=k-reuse-${id}`] },
      }),
      undefined,
      10_000,
    );
    const parsed = JSON.parse(reply ?? "{}") as { result?: { stdout?: string } };
    const stdout = parsed.result?.stdout ?? "";
    assert.ok(stdout.startsWith("py:"), String(reply));
    pids.add(stdout.split(":")[1] ?? "");
  }
  assert.equal(
    pids.size,
    1,
    `expected Python fallback worker reuse, saw PIDs: ${[...pids].join(",")}`,
  );
});
