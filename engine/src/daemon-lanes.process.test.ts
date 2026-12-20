import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import test from "node:test";

import { client, isolate } from "../tooling/daemon-fixture.ts";
import { pythonRegex } from "./parity/regex.ts";

const fakeBridge = `import json, os, sys, time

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
        if "--pidfile" in argv:
            path = argv[argv.index("--pidfile") + 1]
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(str(os.getpid()))
        if "--sleep" in argv:
            time.sleep(float(argv[argv.index("--sleep") + 1]))
        res = {"jsonrpc": "2.0", "id": rid, "result": {"status": 0, "stdout": f"pid={os.getpid()}", "stderr": ""}}
    else:
        res = {"jsonrpc": "2.0", "id": rid, "result": {"status": 0, "stdout": f"fast:{cmd}:{os.getpid()}", "stderr": ""}}
    return res if "id" in req else None

if sys.argv[1:2] == ["--settings"]:
    print(json.dumps(["on", 60, None, 4096, 2, "off"]))
elif sys.argv[1:2] == ["--serve"]:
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
  writeFileSync(ctx.dir + "/assets.yaml", "preferences:\n  daemon:\n    mode: on\n");
  writeFileSync(ctx.dir + "/engine/bridge.py", fakeBridge);
  return ctx;
}

async function waitAliveGone(pid: number): Promise<void> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`expected worker pid ${pid} to have exited`);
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

await test("slow Lane 2 request does not block Lane 0/1, workers spawn lazily, and mixed batches preserve raw ids", async (t) => {
  const { dir, start } = setupFake(t);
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
    '{"jsonrpc":"2.0","id":5,"method":"query","params":{"command":"land-check","argv":["--sleep","3"]}}',
    undefined,
    10_000,
  );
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

  const healthAfterSlow = JSON.parse(
    (await remote('{"jsonrpc":"2.0","id":8,"method":"daemon.health"}')) ?? "{}",
  ) as { result: { lane2_workers: number } };
  assert.equal(healthAfterSlow.result.lane2_workers, 1);

  const mixed = await remote(
    '[{"jsonrpc":"2.0","id":90071992547409931234,"method":"query","params":{"command":"land-check"}},' +
      '{"jsonrpc":"2.0","id":2,"method":"query","params":{"command":"severity"}},' +
      '{"jsonrpc":"2.0","method":"query","params":{"command":"land-check"}}]',
  );
  assert.ok(mixed !== undefined);
  assert.ok(mixed.includes('"id":90071992547409931234,"result":'), mixed);
  assert.ok(mixed.includes('"id":2,"result":'), mixed);
  const parsed = JSON.parse(mixed) as unknown[];
  assert.equal(parsed.length, 2);
});

await test("timed-out Lane 2 worker is terminated and replaced cleanly on the next request", async (t) => {
  const { dir, start } = setupFake(t);
  process.env.AO_LANE2_MAX_WORKERS = "1";
  process.env.AO_LANE2_TIMEOUT_MS = "1000";
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  const { remote } = await client(dir);
  const pidfile = dir + "/slow.pid";

  const timedOut = await remote(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 10,
      method: "query",
      params: { command: "land-check", argv: ["--pidfile", pidfile, "--sleep", "10"] },
    }),
    undefined,
    10_000,
  );
  assert.ok(
    (timedOut ?? "").includes('"code":-32000,"message":"Lane 2 request timed out"'),
    timedOut,
  );
  const killedPid = Number(readFileSync(pidfile, "utf8"));
  assert.ok(Number.isInteger(killedPid) && killedPid > 0);
  await waitAliveGone(killedPid);

  const recovered = await remote(
    '{"jsonrpc":"2.0","id":11,"method":"query","params":{"command":"land-check"}}',
    undefined,
    10_000,
  );
  const match = pythonRegex(String.raw`pid=(\d+)`).exec(recovered ?? "");
  assert.ok(match !== null, recovered);
  assert.notEqual(Number(match[1]), killedPid);
});

await test("Lane 2 queue saturation returns Server busy and SIGTERM stops active Lane 2 workers", async (t) => {
  const { dir, start } = setupFake(t);
  process.env.AO_LANE2_MAX_WORKERS = "1";
  process.env.AO_LANE2_TIMEOUT_MS = "10000";
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  const { remote } = await client(dir);
  const pidfile = dir + "/active.pid";

  const flood = Array.from({ length: 20 }, (_, i) =>
    remote(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 100 + i,
        method: "query",
        params: {
          command: "land-check",
          argv: i === 0 ? ["--pidfile", pidfile, "--sleep", "10"] : ["--sleep", "10"],
        },
      }),
      undefined,
      15_000,
    ),
  );
  const results = await Promise.race([
    Promise.all(flood).then((list) => list),
    (async () => {
      const first = await Promise.any(
        flood.map((p) =>
          p.then((reply) => {
            if (reply?.includes("Server busy") === true) return reply;
            throw new Error("not busy");
          }),
        ),
      );
      return [first];
    })(),
  ]);
  assert.ok(
    results.some((r) => r?.includes("Server busy") === true),
    JSON.stringify(results),
  );

  const exited = once(child, "exit", { signal: AbortSignal.timeout(10_000) });
  child.kill("SIGTERM");
  await exited;
  await Promise.allSettled(flood);
  const activePid = existsSync(pidfile) ? Number(readFileSync(pidfile, "utf8")) : 0;
  if (activePid > 0) await waitAliveGone(activePid);
});
