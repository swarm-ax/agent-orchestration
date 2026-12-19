import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { Agent, request } from "node:http";
import process from "node:process";
import test from "node:test";

import { isolate, mutation, query } from "../tooling/daemon-fixture.ts";
import { runtimePath, socketPath } from "./daemon-checkout.ts";

type Start = ReturnType<typeof isolate>["start"];
type Runtime = { pid: number; engine_version: string; http_url: string; token: string };

async function ready(child: ReturnType<Start>) {
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  const data = JSON.parse(readFileSync(runtimePath(socketPath()), "utf8")) as Runtime;
  assert.equal(data.pid, child.pid);
  return data;
}

await test("invalid AO_EVENT_MAX_WAITERS gives one repair", async (t) => {
  const { start } = isolate(t);
  process.env.AO_EVENT_MAX_WAITERS = "0";
  const child = start();
  await once(child, "close", { signal: AbortSignal.timeout(10000) });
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
          signal: AbortSignal.timeout(10000),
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
              localPort,
            }),
          );
          res.once("error", reject);
        },
      );
      req.once("error", reject);
      req.end(raw);
    });
  const write = (id: number, ref: string, key: string, cwd?: string) =>
    JSON.stringify({
      ...(JSON.parse(mutation("rel.jsonl")) as object),
      id,
      ...(cwd === undefined ? {} : { cwd }),
      params: {
        command: "log",
        argv: [
          "--ledger",
          "rel.jsonl",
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
  const first = await postKeepAlive(write(1, "ref-a", "ka-a", wtA));
  assert.equal(first.status, 200);
  assert.notEqual(first.connection, "close");
  const second = await postKeepAlive(write(2, "ref-b", "ka-b", wtB));
  assert.equal(second.status, 200);
  assert.equal(second.localPort, first.localPort);
  const third = await postKeepAlive(write(3, "ref-daemon", "ka-d"));
  assert.equal(third.status, 200);
  assert.equal(third.localPort, first.localPort);
  assert.ok(readFileSync(wtA + "/rel.jsonl", "utf8").includes("ref-a"));
  assert.ok(!readFileSync(wtA + "/rel.jsonl", "utf8").includes("ref-b"));
  assert.ok(readFileSync(wtB + "/rel.jsonl", "utf8").includes("ref-b"));
  assert.ok(readFileSync(daemonDir + "/rel.jsonl", "utf8").includes("ref-daemon"));
  assert.ok(!readFileSync(daemonDir + "/rel.jsonl", "utf8").includes("ref-a"));
  const closedByClient = await postKeepAlive(query(4), { Connection: "close" });
  assert.equal(closedByClient.status, 200);
  assert.equal(closedByClient.connection, "close");
  // Leave an idle keep-alive socket open and verify shutdown completes promptly.
  const idle = await postKeepAlive(query(5));
  assert.equal(idle.status, 200);
  assert.notEqual(idle.connection, "close");
  const closed = once(child, "close", { signal: AbortSignal.timeout(10000) });
  child.kill("SIGTERM");
  await closed;
  assert.equal(child.exitCode, 0, child.errors);
  assert.ok(!existsSync(runtimePath(socketPath())));
});
