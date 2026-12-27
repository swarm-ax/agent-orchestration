import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";

import { client, direct, isolate, query } from "../tooling/daemon-fixture.ts";
import { isolatedTs } from "../tooling/tests/ts-transport.ts";

void test("local --rpc keeps Python bytes with no daemon, bridge or interpreter", (t) => {
  const raws = [
    query(1),
    query(2).replace('"id":2', '"id":1234567890123456789'),
    "{",
    query(3).replace('"id":3,', ""),
    query(4).replace('"id":4', '"id":{}'),
  ];
  const expected = raws.map(direct);
  const { cli } = isolatedTs(t);
  process.env.AO_NO_DAEMON = "1";
  for (const [i, input] of raws.entries()) {
    const child = spawnSync(process.execPath, [cli, "--rpc"], {
      input,
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, expected[i]);
  }
});

void test("daemon runs fast calls in-process and slow calls in a worker without Python", async (t) => {
  const fast = query(1);
  const slow = JSON.stringify({
    jsonrpc: "2.0",
    method: "query",
    id: 2,
    params: { command: "scope", argv: [] },
  });
  const answers = [direct(fast), direct(slow)];
  const directInvalid = direct(fast.replace('"id":1', '"id":{}'));
  const { dir, start } = isolatedTs(t);
  const child = start();
  await Promise.race([
    once(child.stdout, "data"),
    once(child, "close").then(() => assert.fail(child.errors)),
  ]);
  const { remote } = await client(dir);
  assert.equal(await remote(fast.replace('"id":1,', "")), "");
  assert.equal(await remote(fast.replace('"id":1', '"id":{}')), directInvalid);
  const health = () => remote('{"jsonrpc":"2.0","method":"daemon.health","id":3}');
  assert.equal(await remote(fast), answers[0]);
  assert.ok(((await health()) ?? "").includes('"worker_pid":' + String(child.pid)));
  assert.equal(await remote(slow, undefined, 20000), answers[1]);
  assert.ok(((await health()) ?? "").includes('"lane2_workers":1'));
});

void test("a stalled worker does not block a concurrent fast query and is reaped", async (t) => {
  const { dir, start } = isolatedTs(t);
  const hook = dir + "/stall.mjs";
  const pid = dir + "/worker.pid";
  writeFileSync(
    hook,
    `
    import { writeFileSync } from "node:fs";
    if (process.argv[2] === "--rpc-worker") {
      writeFileSync(${JSON.stringify(pid)}, String(process.pid));
      process.on("SIGTERM", () => {});
      await new Promise(() => setInterval(() => {}, 1000));
    }
  `,
  );
  process.env.NODE_OPTIONS = "--import=" + hook;
  process.env.AO_LANE2_TIMEOUT_MS = "3000";
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(20000) });
  const { remote } = await client(dir);
  const slow = remote(query(7).replace("severity", "scope"), undefined, 20000);
  await waitFor(() => existsSync(pid));
  const worker = Number(readFileSync(pid, "utf8"));
  assert.ok(((await remote(query(8))) ?? "").includes('"status":0'));
  process.kill(worker, 0);
  assert.ok(
    ((await slow) ?? "").includes(
      '"id":7,"error":{"code":-32000,"message":"Lane 2 request timed out"',
    ),
  );
  await waitFor(() => {
    try {
      process.kill(worker, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  });
});

async function waitFor(ready: () => boolean) {
  const deadline = Date.now() + 15000;
  while (!ready()) {
    assert.ok(Date.now() < deadline);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

void test("the isolated lane switches to Python only on explicit defer", async (t) => {
  const slow = JSON.stringify({
    jsonrpc: "2.0",
    method: "query",
    id: 1,
    params: { command: "scope", argv: ["--help"] },
  });
  const answer = direct(slow);
  const { dir, start } = isolate(t);
  cpSync("contracts", dir + "/engine/contracts", { recursive: true });
  process.env.AO_DAEMON_BACKEND = "ts";
  process.env.AO_LANE2_MAX_WORKERS = "1";
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(20000) });
  const { remote } = await client(dir);
  assert.equal(await remote(slow, undefined, 20000), answer);
  const admitted = query(6).replace("severity", "scope");
  assert.equal(await remote(admitted, undefined, 20000), direct(admitted));
});

void test("a worker crash after a partial reply is terminal", async (t) => {
  const { dir, start } = isolatedTs(t);
  const hook = dir + "/crash.mjs";
  const seen = dir + "/started";
  writeFileSync(
    hook,
    `
    import { appendFileSync, writeSync } from "node:fs";
    if (process.argv[2] === "--rpc-worker") {
      appendFileSync(${JSON.stringify(seen)}, "1");
      writeSync(1, '{"status":"defer"}');
      process.exit(1);
    }
  `,
  );
  process.env.NODE_OPTIONS = "--import=" + hook;
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(20000) });
  const { remote } = await client(dir);
  const reply = await remote(query(9).replace("severity", "scope"));
  assert.ok((reply ?? "").includes("Lane 2 worker exited"));
  assert.equal(readFileSync(seen, "utf8"), "1");
  assert.ok(((await remote(query(10))) ?? "").includes('"status":0'));
});
