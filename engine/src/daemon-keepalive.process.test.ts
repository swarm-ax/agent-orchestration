import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Agent, request } from "node:http";
import process from "node:process";
import test from "node:test";

import { isolate, mutation, query } from "../tooling/daemon-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../tooling/process-timeout.fixture.ts";
import { runtimePath, socketPath } from "./daemon-checkout.ts";

type Start = ReturnType<typeof isolate>["start"];
type Runtime = { pid: number; engine_version: string; http_url: string; token: string };

async function ready(child: ReturnType<Start>) {
  await once(child.stdout, "data", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
  const data = JSON.parse(readFileSync(runtimePath(socketPath()), "utf8")) as Runtime;
  assert.equal(data.pid, child.pid);
  return data;
}

await test("invalid AO_EVENT_MAX_WAITERS gives one repair", async (t) => {
  const { start } = isolate(t);
  process.env.AO_EVENT_MAX_WAITERS = "0";
  const child = start();
  await once(child, "close", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
  assert.equal(child.exitCode, 1);
  assert.equal(child.errors.trim().split("\n").length, 1);
  assert.ok(child.errors.includes("action: set AO_EVENT_MAX_WAITERS"));
});

await test("HTTP/1.1 keep-alive reuses one loopback socket without leaking cwd and stops promptly", async (t) => {
  const { dir, start } = isolate(t);
  const daemonDir = dir + "/daemon-cwd";
  const wtA = dir + "/wt-a";
  const wtB = dir + "/wt-b";
  for (const d of [daemonDir, wtA, wtB]) mkdirSync(d);
  const prevCwd = process.cwd();
  process.chdir(daemonDir);
  t.after(() => process.chdir(prevCwd));
  const child = start("60", "0");
  const data = await ready(child);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const postKeepAlive = (raw: string, extra: Record<string, string> = {}) =>
    new Promise<{
      status: number | undefined;
      body: string;
      connection: string | undefined;
      keepAlive: string | string[] | undefined;
      localPort: number | undefined;
    }>((resolve, reject) => {
      const req = request(
        data.http_url,
        {
          method: "POST",
          agent,
          headers: {
            Authorization: "Bearer " + data.token,
            "X-Orch-Client-Version": data.engine_version,
            ...extra,
          },
          signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS),
        },
        (res) => {
          const localPort = res.socket.localPort;
          let body = "";
          res.setEncoding("utf8").on("data", (chunk: string) => {
            body += chunk;
          });
          res.once("end", () =>
            resolve({
              status: res.statusCode,
              body,
              connection: res.headers.connection,
              keepAlive: res.headers["keep-alive"],
              localPort,
            }),
          );
          res.once("error", reject);
        },
      );
      req.once("error", reject);
      req.end(raw);
    });
  const write = (id: number, repo: string, ref: string, key: string, cwd?: string) =>
    JSON.stringify({
      ...(JSON.parse(mutation("rel.jsonl")) as object),
      id,
      ...(cwd === undefined ? {} : { cwd }),
      params: {
        command: "log",
        argv: [
          "--ledger",
          "rel.jsonl",
          "--repo",
          repo,
          "--ref",
          ref,
          "--complexity",
          "standard",
          "--risk",
          "low",
          "--provider",
          "codex",
          "--model",
          "gpt-6.2-sol",
          "--effort",
          "low",
          "--idempotency-key",
          key,
        ],
      },
    });
  const first = await postKeepAlive(write(1, "repo-a", "ref-a", "ka-a", wtA));
  assert.equal(first.status, 200);
  assert.ok(first.body.includes('"status":0'), first.body);
  assert.equal(first.connection, "keep-alive");
  assert.equal(first.keepAlive, "timeout=5");
  const second = await postKeepAlive(write(2, "repo-b", "ref-b", "ka-b", wtB));
  assert.equal(second.status, 200);
  assert.ok(second.body.includes('"status":0'), second.body);
  assert.equal(second.connection, "keep-alive");
  assert.equal(second.keepAlive, "timeout=5");
  assert.equal(second.localPort, first.localPort);
  const third = await postKeepAlive(write(3, "repo-d", "ref-daemon", "ka-d"));
  assert.equal(third.status, 200);
  assert.ok(third.body.includes('"status":0'), third.body);
  assert.equal(third.connection, "keep-alive");
  assert.equal(third.localPort, first.localPort);
  assert.ok(readFileSync(wtA + "/rel.jsonl", "utf8").includes("ref-a"));
  assert.ok(!readFileSync(wtA + "/rel.jsonl", "utf8").includes("ref-b"));
  assert.ok(readFileSync(wtB + "/rel.jsonl", "utf8").includes("ref-b"));
  assert.ok(readFileSync(daemonDir + "/rel.jsonl", "utf8").includes("ref-daemon"));
  assert.ok(!readFileSync(daemonDir + "/rel.jsonl", "utf8").includes("ref-a"));

  // Uniform cwd validation: single relative cwd, daemon.health relative cwd, and mixed batch.
  const badSingle = await postKeepAlive(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 10,
      method: "query",
      cwd: "relative/path",
      params: { command: "severity" },
    }),
  );
  assert.equal(badSingle.status, 200);
  assert.deepEqual(JSON.parse(badSingle.body), {
    jsonrpc: "2.0",
    id: 10,
    error: { code: -32602, message: "Invalid cwd" },
  });
  const badHealth = await postKeepAlive(
    JSON.stringify({ jsonrpc: "2.0", id: 11, method: "daemon.health", cwd: "relative/path" }),
  );
  assert.equal(badHealth.status, 200);
  assert.deepEqual(JSON.parse(badHealth.body), {
    jsonrpc: "2.0",
    id: 11,
    error: { code: -32602, message: "Invalid cwd" },
  });
  const mixedBatch = await postKeepAlive(
    JSON.stringify([
      { jsonrpc: "2.0", id: 12, method: "query", params: { command: "severity" } },
      {
        jsonrpc: "2.0",
        id: 13,
        method: "query",
        cwd: "relative/path",
        params: { command: "severity" },
      },
      {
        jsonrpc: "2.0",
        id: 14,
        method: "query",
        cwd: wtB,
        params: { command: "history", argv: ["--ledger", "rel.jsonl"] },
      },
    ]),
  );
  assert.equal(mixedBatch.status, 200);
  const batchReplies = JSON.parse(mixedBatch.body) as {
    id: number;
    result?: { status: number; stdout: string };
    error?: { code: number; message: string };
  }[];
  const [firstReply, secondReply, thirdReply] = batchReplies;
  assert.ok(firstReply !== undefined && thirdReply !== undefined);
  assert.equal(batchReplies.length, 3);
  assert.equal(firstReply.id, 12);
  assert.equal(firstReply.result?.status, 0);
  assert.deepEqual(secondReply, {
    jsonrpc: "2.0",
    id: 13,
    error: { code: -32602, message: "Invalid cwd" },
  });
  assert.equal(thirdReply.id, 14);
  assert.ok(thirdReply.result?.stdout.includes("ref-b") === true);

  const closedByClient = await postKeepAlive(query(4), { Connection: "close" });
  assert.equal(closedByClient.status, 200);
  assert.equal(closedByClient.connection, "close");
  // Leave an idle keep-alive socket open and verify shutdown completes well before keepAliveTimeout (5000ms).
  const idle = await postKeepAlive(query(5));
  assert.equal(idle.status, 200);
  assert.equal(idle.connection, "keep-alive");
  assert.equal(idle.keepAlive, "timeout=5");
  const closed = once(child, "close", { signal: AbortSignal.timeout(4000) }); // timeout-contract: require shutdown before the 5 s idle keep-alive expires
  child.kill("SIGTERM");
  await closed;
  assert.equal(child.exitCode, 0, child.errors);
  assert.ok(!existsSync(runtimePath(socketPath())));
});

await test("HTTP cwd validation rejects surrogates and malformed RPC without 502 and preserves large batch IDs", async (t) => {
  const { dir, start } = isolate(t);
  const wtB = dir + "/wt-b";
  mkdirSync(wtB);
  const child = start("60", "0");
  const data = await ready(child);
  const post = (raw: string) =>
    new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      const req = request(
        data.http_url,
        {
          method: "POST",
          agent: false,
          headers: {
            Authorization: "Bearer " + data.token,
            "X-Orch-Client-Version": data.engine_version,
          },
          signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS),
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8").on("data", (chunk: string) => {
            body += chunk;
          });
          res.once("end", () => resolve({ status: res.statusCode, body }));
          res.once("error", reject);
        },
      );
      req.once("error", reject);
      req.end(raw);
    });

  const surrogate = await post(
    '{"jsonrpc":"2.0","id":20,"method":"query","cwd":"/tmp/\\ud800","params":{"command":"severity"}}',
  );
  assert.equal(surrogate.status, 200);
  assert.deepEqual(JSON.parse(surrogate.body), {
    jsonrpc: "2.0",
    id: 20,
    error: { code: -32602, message: "Invalid cwd" },
  });
  const badIdObj = await post(
    '{"jsonrpc":"2.0","id":{"x":1},"method":"query","cwd":"rel","params":{"command":"severity"}}',
  );
  assert.equal(badIdObj.status, 200);
  assert.deepEqual(JSON.parse(badIdObj.body), {
    jsonrpc: "2.0",
    id: null,
    error: { code: -32600, message: "Invalid Request" },
  });
  const badNoId = await post('{"cwd":"rel"}');
  assert.equal(badNoId.status, 200);
  assert.deepEqual(JSON.parse(badNoId.body), {
    jsonrpc: "2.0",
    id: null,
    error: { code: -32600, message: "Invalid Request" },
  });
  const badNotif = await post(
    '{"jsonrpc":"2.0","method":"query","cwd":"rel","params":{"command":"severity"}}',
  );
  assert.equal(badNotif.status, 202);
  assert.equal(badNotif.body, "");
  const trickyBatch = await post(
    '[{"jsonrpc":"2.0","id":9007199254740993,"method":"query","cwd":' +
      JSON.stringify(wtB) +
      ',"params":{"command":"severity"}},' +
      '[{"jsonrpc":"2.0","id":99,"method":"query","params":{"command":"severity"}}],' +
      '{"cwd":"rel"},' +
      '{"jsonrpc":"2.0","id":[1],"method":"query","cwd":"rel","params":{"command":"severity"}}]',
  );
  assert.equal(trickyBatch.status, 200);
  assert.ok(trickyBatch.body.includes('"id":9007199254740993'), trickyBatch.body);
  const trickyReplies = JSON.parse(trickyBatch.body) as {
    id: unknown;
    error?: { code: number; message: string };
    result?: { status: number };
  }[];
  assert.equal(trickyReplies.length, 4);
  assert.equal(trickyReplies[0]?.result?.status, 0);
  for (const idx of [1, 2, 3] as const) {
    assert.deepEqual(trickyReplies[idx], {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request" },
    });
  }

  // Valid id with bad jsonrpc / missing method / empty method and bad cwd -> HTTP 200, -32600, id: null.
  for (const raw of [
    '{"jsonrpc":"1.0","id":7,"method":"query","cwd":"rel","params":{"command":"severity"}}',
    '{"jsonrpc":"2.0","id":7,"cwd":"rel"}',
    '{"jsonrpc":"2.0","id":7,"method":"","cwd":"rel"}',
    '{"jsonrpc":"2.0","id":true,"method":"daemon.health"}',
    '{"jsonrpc":"2.0","id":7,"method":"","params":{"command":"severity"}}',
  ]) {
    const res = await post(raw);
    assert.equal(res.status, 200, raw + " -> " + res.body);
    assert.deepEqual(JSON.parse(res.body), {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request" },
    });
  }

  // Local -32602 Invalid cwd preserves large integer id verbatim (single and mixed batch).
  const singleBigId = await post(
    '{"jsonrpc":"2.0","id":9007199254740993,"method":"query","cwd":"rel","params":{"command":"severity"}}',
  );
  assert.equal(singleBigId.status, 200);
  assert.ok(singleBigId.body.includes('"id":9007199254740993'), singleBigId.body);
  assert.ok(singleBigId.body.includes('"code":-32602'), singleBigId.body);

  const batchBigId = await post(
    '[{"jsonrpc":"2.0","id":9007199254740993,"method":"query","cwd":"rel","params":{"command":"severity"}},' +
      '{"jsonrpc":"2.0","id":1,"method":"query","params":{"command":"severity"}}]',
  );
  assert.equal(batchBigId.status, 200);
  assert.ok(batchBigId.body.includes('"id":9007199254740993'), batchBigId.body);
  assert.ok(batchBigId.body.includes('"code":-32602'), batchBigId.body);

  // Empty method inside a batch returns -32600 with id: null identically to single requests.
  const emptyMethodBatch = await post(
    '[{"jsonrpc":"2.0","id":7,"method":""},{"jsonrpc":"2.0","id":8,"method":"query","params":{"command":"severity"}}]',
  );
  assert.equal(emptyMethodBatch.status, 200);
  const emptyBatchReplies = JSON.parse(emptyMethodBatch.body) as {
    id: unknown;
    error?: { code: number; message: string };
    result?: { status: number };
  }[];
  const [eb0, eb1] = emptyBatchReplies;
  assert.ok(eb1 !== undefined);
  assert.deepEqual(eb0, {
    jsonrpc: "2.0",
    id: null,
    error: { code: -32600, message: "Invalid Request" },
  });
  assert.equal(eb1.id, 8);
  assert.equal(eb1.result?.status, 0);
});

await test("HTTP rejects malformed reply containing both result and error missing message with 502", async (t) => {
  const { dir, start } = isolate(t);
  process.env.AO_DAEMON_BACKEND = "python";
  writeFileSync(
    dir + "/engine/bridge.py",
    'import sys\nfor line in sys.stdin: print(\'{"jsonrpc":"2.0","id":1,"result":{"pid":1,"engine_version":"x"},"error":{"code":-32600}}\',flush=True)\n',
  );
  const child = start("60", "0");
  const data = await ready(child);
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(
      data.http_url,
      {
        method: "POST",
        agent: false,
        headers: {
          Authorization: "Bearer " + data.token,
          "X-Orch-Client-Version": data.engine_version,
        },
        signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS),
      },
      (res) => {
        res.resume();
        res.once("end", () => resolve(res.statusCode));
      },
    );
    req.once("error", reject);
    req.end('{"jsonrpc":"2.0","id":1,"method":"query","params":{"command":"severity"}}');
  });
  assert.equal(status, 502);
});
