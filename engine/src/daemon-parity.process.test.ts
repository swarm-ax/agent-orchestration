import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  mkdirSync,
  readdirSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer, type AddressInfo, type Socket } from "node:net";
import test from "node:test";

import fc from "fast-check";

import { client, direct, isolate, query } from "../tooling/daemon-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../tooling/process-timeout.fixture.ts";
import { grouped } from "./daemon-group.ts";
import { daemonSend } from "./mcp/daemon.ts";

function request(ledger: string, write: boolean, id: number) {
  const argv = ["--ledger", ledger];
  if (write)
    argv.push(
      "--event",
      "friction",
      "--category",
      "navigation",
      "--ref",
      "task-" + id,
      "--note",
      "Test",
      "--severity",
      "P2",
      "--unlinked",
      "--idempotency-key",
      "key-" + id,
      "--now",
      "2026-01-01T00:00:00Z",
    );
  return {
    jsonrpc: "2.0",
    method: write ? "mutate" : "query",
    id,
    params: { command: write ? "log" : "history", argv },
  };
}

await test("1–64 concurrent arrivals match serial worker replies and exact JSONL", async (t) => {
  const { dir } = isolate(t);
  const ledger = dir + "/ledger";
  const bridge = dir + "/engine/bridge.py";
  writeFileSync(
    bridge,
    readFileSync(bridge, "utf8").replace(
      "def main():",
      `
import itertools, uuid
os.environ["AO_HOST_ID"]="fixture"
ids = itertools.count(1)
uuid.uuid4 = lambda: uuid.UUID(int=next(ids))
def main():`,
    ),
  );
  function run(lines: string[]) {
    rmSync(ledger, { force: true });
    rmSync(dir + "/.idempotency", { recursive: true, force: true });
    const child = spawnSync("python3", ["-I", bridge, "--serve", "--durable"], {
      input: lines.join("\n") + "\n",
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout.split('"status":0').length - 1, lines.length);
    return { replies: child.stdout, bytes: existsSync(ledger) ? readFileSync(ledger) : null };
  }
  await fc.assert(
    fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 64 }), async (flags) => {
      const lines: string[] = [];
      const { dispatch, flush } = grouped({ delay: 2, durable: true }, (line) => {
        lines.push(line);
        return Promise.resolve(line);
      });
      const requests = flags.map((write, id) => request(ledger, write, id));
      const arrivals = requests.map((item) => "null\t" + JSON.stringify(item));
      const replies = arrivals.map((line, index) => dispatch(line, requests[index]));
      flush();
      assert.deepEqual(await Promise.all(replies), lines);
      assert.deepEqual(run(lines), run(arrivals.map((line) => "1\t" + line)));
    }),
    {
      endOnFailure: true,
      numRuns: 8,
      examples: [[Array.from({ length: 64 }, (_, i) => i % 3 !== 0)]],
    },
  );
});

const call = (id: number, command: string, argv: string[] = [], method = "mutate") => ({
  jsonrpc: "2.0",
  id,
  method,
  params: { command, argv },
});
const fast = call(2, "surface", [], "query");
const fixtureDeadlineMs = 30_000;
const deferred = (id: number) =>
  call(id, "decide", [
    "--fixture-force-python",
    "plan.md",
    "item-" + id,
    "Accept",
    "--source",
    "fixture",
    "--idempotency-key=k" + id,
  ]);

await test("daemon CLI selects its backend at startup, independently of the caller", async (t) => {
  const { dir, start } = isolate(t);
  cpSync("contracts", dir + "/engine/contracts", { recursive: true });
  writeFileSync(dir + "/assets.yaml", "preferences:\n  daemon:\n    mode: on\n");
  const copy = await client(dir);
  for (const backend of ["ts", undefined, "TS"]) {
    if (backend === undefined) delete process.env.AO_DAEMON_BACKEND;
    else process.env.AO_DAEMON_BACKEND = backend;
    process.env.AO_ENGINE = backend === "ts" ? "python" : "ts";
    const child = start();
    await once(child.stdout, "data", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
    process.env.AO_DAEMON_BACKEND = backend === "ts" ? "python" : "ts";
    const reply = await copy.remote(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "daemon.health" }),
    );
    const { result } = JSON.parse(reply ?? "{}") as {
      result: { pid: number; worker_pid: number; ts_backend?: boolean };
    };
    assert.equal(result.pid, child.pid);
    assert.equal(result.ts_backend, backend === "TS" ? undefined : true);
    assert.equal(result.worker_pid === child.pid, backend !== "TS");
    const closed = once(child, "close", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
    child.kill();
    await closed;
  }
});

await test("fast and slow deferred mutations report missing Python before caller skew", async (t) => {
  const { dir, start } = isolate(t);
  cpSync("contracts", dir + "/engine/contracts", { recursive: true });
  writeFileSync(dir + "/assets.yaml", "preferences:\n  daemon:\n    mode: on\n");
  process.env.PATH = dir;
  process.env.AO_DAEMON_BACKEND = "ts";
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
  const { remote } = await client(dir);
  const requests = [
    deferred(1),
    call(2, "probe", ["--fixture-force-python", "--idempotency-key=k2"]),
  ];
  const replies = [];
  for (const mutation of requests)
    replies.push(JSON.parse((await remote(JSON.stringify(mutation))) ?? "null") as unknown);
  assert.deepEqual(
    replies,
    requests.map(({ id }) => ({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32000,
        message:
          "Python unavailable for deferred RPC; action: install python3 and restart the daemon",
      },
    })),
  );
});

await test("Node daemon without Python matches a keyed log and replay where flock is available", async (t) => {
  // capability: keyed writes require flock
  if (!existsSync("/usr/bin/flock")) return t.skip("keyed writes require flock");
  const { dir, start } = isolate(t);
  cpSync("contracts", dir + "/engine/contracts", { recursive: true });
  writeFileSync(dir + "/assets.yaml", "preferences:\n  daemon:\n    mode: on\n");
  const expected = direct(query(2));
  const log = JSON.stringify({
    ...call(3, "log", [
      "--event",
      "friction",
      "--ref",
      "test",
      "--note",
      "note",
      "--repo",
      "orchard",
      "--idempotency-key=one",
    ]),
    cwd: dir,
  });
  const ledger = dir + "/ledger.jsonl";
  const oracle = direct(log);
  assert.ok(oracle.includes('"status":0'), oracle);
  rmSync(ledger);
  rmSync(dir + "/.idempotency", { recursive: true });
  rmSync(dir + "/engine/bridge.py");
  rmSync(dir + "/skills/agent-orchestration/scripts", { recursive: true });
  process.env.PATH = dir;
  process.env.AO_DAEMON_BACKEND = "ts";
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
  const { remote } = await client(dir);
  assert.deepEqual(JSON.parse((await remote(query(2))) ?? "null"), JSON.parse(expected));
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(JSON.parse((await remote(log)) ?? "null"), JSON.parse(oracle));
  }
  assert.equal(readFileSync(ledger, "utf8").trim().split("\n").length, 1);
});

async function fixture(t: test.TestContext, durable = false) {
  let cleanup: (() => Promise<void>) | undefined;
  const connections = new Set<Socket>();
  t.after(async () => {
    for (const socket of connections) socket.destroy();
    await cleanup?.();
  });
  const { dir } = isolate(t);
  cpSync("contracts", dir + "/engine/contracts", { recursive: true });
  process.env.XDG_CONFIG_HOME = dir + "/.config";
  process.env.AO_LANE2_MAX_WORKERS = "1";
  process.env.AO_LANE2_TIMEOUT_MS = "12000";
  writeFileSync(
    dir + "/assets.yaml",
    "preferences:\n  daemon:\n    mode: on\n    durability: " + (durable ? "on" : "off") + "\n",
  );
  const gate = createServer((socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
    socket.resume();
  });
  gate.listen(0, "127.0.0.1");
  await once(gate, "listening");
  t.after(() => {
    gate.close();
  });
  const log = dir + "/calls";
  writeFileSync(
    dir + "/engine/bridge.py",
    `import json, os, socket, sys
assert ("--durable" in sys.argv) == ${durable ? "True" : "False"}
def handle(req):
    cmd = req["params"]["command"]
    if cmd == "land-check" or req["id"] >= 90:
        with socket.create_connection(("127.0.0.1",${(gate.address() as AddressInfo).port})) as gate:
            gate.recv(1)
    return dict(jsonrpc="2.0",id=req["id"],result=dict(status=0,stdout=f"py:{cmd}:{os.getpid()}",stderr=""))
for line in sys.stdin:
    ctx, raw = line.rstrip().split("\\t")[-2:]
    req = json.loads(raw)
    with open(${JSON.stringify(log)},"a") as out:
        print(json.dumps([json.loads(ctx)["cwd"], [r.get("id") for r in req] if isinstance(req,list) else req["id"]]),file=out)
    print(json.dumps([handle(r) for r in req if "id" in r] if isinstance(req,list) else handle(req)),flush=True)
`,
  );
  const child = spawn(process.execPath, [dir + "/engine/src/cli.ts", "daemon", "--foreground"], {
    env: { ...process.env, AO_DAEMON_BACKEND: "ts" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  cleanup = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const done = once(child, "close", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
    child.kill();
    await done;
  };
  const [startup] = (await once(child.stdout, "data", {
    signal: AbortSignal.timeout(fixtureDeadlineMs),
  })) as [Buffer];
  assert.ok(startup.toString().startsWith("listening "), startup.toString());
  const { remote } = await client(dir);
  const ready = async () =>
    (await once(gate, "connection", { signal: AbortSignal.timeout(fixtureDeadlineMs) })) as [
      Socket,
    ];
  async function dropReply(raw: string) {
    const entered = ready();
    const controller = new AbortController();
    const pending = remote(
      raw,
      (path) => createConnection({ path, signal: controller.signal }),
      fixtureDeadlineMs,
    );
    let connection: Socket | undefined;
    try {
      [connection] = await Promise.race([
        entered,
        pending.then(() => assert.fail("RPC finished before the worker entered the gate")),
      ]);
      controller.abort();
      return await pending;
    } finally {
      if (connection === undefined) controller.abort();
      else connection.destroy();
    }
  }
  const calls = () =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown);
  return { dir, remote, ready, dropReply, calls };
}

for (const durable of [true, false]) {
  await test(
    "slow batch member leaves fast Python available at cap one, durable=" + durable,
    async (t) => {
      const { remote, ready } = await fixture(t, durable);
      const entered = ready();
      const batch = remote(
        JSON.stringify([
          // An ordinary keyed land-check can finish in TypeScript. A first forge read
          // reaches the slow Python fixture in both durability modes.
          call(1, "land-check", [
            "--ref",
            "github.com/org/demo#15",
            "--risk",
            "low",
            "--target",
            "github.com/org/demo#15",
            "--adapter",
            "fixture",
            "--idempotency-key=slow",
          ]),
          fast,
        ]),
        undefined,
        fixtureDeadlineMs,
      );
      const [connection] = await Promise.race([
        entered,
        batch.then(() => assert.fail("Batch finished before the slow worker entered the gate")),
      ]);
      const concurrent = await Promise.race([
        remote(JSON.stringify({ ...fast, id: 3 }), undefined, fixtureDeadlineMs),
        once(connection, "end").then(() =>
          assert.fail("Slow worker left the gate before the concurrent query replied"),
        ),
        batch.then(() => assert.fail("Batch finished before the concurrent query replied")),
      ]);
      assert.ok(concurrent?.includes("py:surface:") === true, concurrent);
      const replies = JSON.parse((await batch) ?? "null") as {
        id: number;
        error?: { message: string };
        result?: { stdout: string };
      }[];
      assert.equal(replies[0]?.error?.message, "Lane 2 request timed out");
      assert.equal(replies[1]?.id, 2);
      assert.ok(replies[1].result?.stdout.startsWith("py:surface") === true);
    },
  );
}

await test("defer one list before keyed log effects and split distinct working directories", async (t) => {
  const { dir, remote, calls } = await fixture(t);
  const ledger = dir + "/ledger.jsonl";
  const log = call(3, "log", [
    "--event",
    "friction",
    "--ref",
    "test",
    "--note",
    "note",
    "--repo",
    "orchard",
    "--idempotency-key=one",
  ]);
  const whole = await remote(
    JSON.stringify([
      { ...log, cwd: dir },
      { ...deferred(4), cwd: dir },
    ]),
  );
  assert.ok(whole?.includes("py:log") === true);
  assert.deepEqual(calls(), [[dir, [3, 4]]]);
  assert.equal(existsSync(ledger), false);
  const receipts = () =>
    existsSync(dir + "/.idempotency")
      ? readdirSync(dir + "/.idempotency").filter((name) => name.endsWith(".json"))
      : [];
  assert.deepEqual(receipts(), []);
  const other = dir + "/other";
  mkdirSync(other);
  const split = await remote(
    JSON.stringify([
      { ...deferred(5), cwd: dir },
      { ...deferred(6), cwd: other },
    ]),
  );
  assert.equal(split?.split("py:decide").length, 3);
  assert.deepEqual(calls().slice(1), [
    [dir, 5],
    [other, 6],
  ]);
  // The same call on its own must exercise the native write and receipt path.
  if (existsSync("/usr/bin/flock")) {
    const single = await remote(JSON.stringify({ ...log, cwd: dir }));
    assert.equal(calls().length, 3, single);
    assert.equal(existsSync(ledger), true, single);
    assert.equal(receipts().length, 1);
  }
});

for (const input of [{ ...fast, id: 90 }, deferred(91)]) {
  await test("MCP lost reply after dispatch of " + input.method, async (t) => {
    const { dropReply, calls } = await fixture(t, true);
    let local = 0;
    const send = daemonSend(
      () => {
        local++;
        return Promise.resolve({ result: "local" });
      },
      () =>
        Promise.resolve({
          enabled: () => Promise.resolve(true),
          keyed: () => true,
          remote: dropReply,
        }),
    );
    const result = await send(input);
    assert.equal(calls().length, 1);
    assert.equal(local, input.method === "query" ? 1 : 0);
    if (input.method === "query") assert.deepEqual(result, { result: "local" });
    else assert.ok(JSON.stringify(result).includes("outcome unknown"));
  });
}

await test("lost mixed batch cannot retry a write and keeps raw ids and notifications", async (t) => {
  const { dropReply, calls } = await fixture(t);
  const raw = JSON.stringify([deferred(91), fast, { ...fast, id: undefined }]).replace(
    '"id":91',
    '"id":91000000000000001',
  );
  const result = await dropReply(raw);
  assert.ok(result !== undefined && result.includes('"id":91000000000000001'));
  assert.equal(result.split("outcome unknown").length, 3);
  assert.equal(calls().length, 1);
});

await test("invalid headers match Python through the daemon and direct Node executor", async (t) => {
  const { remote } = await fixture(t);
  const { executeRpc } = await import("./rpc-executor.ts");
  const { validReply } = await import("./daemon-client.ts");
  const write = deferred(7);
  const inputs = [
    { ...write, jsonrpc: "1.0" },
    { ...write, jsonrpc: undefined },
    { ...write, method: undefined },
    { ...write, method: 1 },
    { ...write, id: true },
    { ...write, id: {} },
    { ...write, id: [] },
    { ...write, jsonrpc: "1.0", id: undefined },
  ].map((item) => JSON.stringify(item));
  const oracle = spawnSync("python3", ["-I", "bridge.py", "--serve"], {
    input: inputs.map((raw) => "null\t" + raw + "\n").join(""),
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(oracle.status, 0, oracle.stderr);
  const expected = oracle.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
  const results = [];
  for (const raw of inputs) {
    results.push(JSON.parse((await remote(raw)) ?? "null") as unknown);
  }
  assert.deepEqual(results, expected);
  for (const [i, raw] of inputs.entries()) {
    assert.deepEqual(JSON.parse(executeRpc(Buffer.from(raw)) ?? "null"), expected[i]);
    assert.equal(validReply(raw, ""), false);
  }
  assert.equal(validReply(JSON.stringify(write), JSON.stringify(expected[0])), false);
});

await test("lost batch reply only reports uncertainty for well-formed calls", async (t) => {
  const { remote, ready, calls } = await fixture(t);
  const entered = ready();
  const raw = JSON.stringify([deferred(91), { ...deferred(4), id: true }]);
  const pending = remote(raw, undefined, 1000);
  const [connection] = await entered;
  const result = await pending;
  connection.end();
  assert.equal(calls().length, 1);
  assert.ok(result !== undefined);
  const replies = JSON.parse(result) as unknown[];
  assert.ok(JSON.stringify(replies[0]).includes("outcome unknown"));
  assert.deepEqual(replies[1], {
    jsonrpc: "2.0",
    id: null,
    error: { code: -32600, message: "Invalid Request" },
  });
});
