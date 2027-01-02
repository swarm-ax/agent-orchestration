import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import test, { type TestContext } from "node:test";

import { isolate } from "../tooling/daemon-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../tooling/process-timeout.fixture.ts";
import { socketTempPrefix } from "../tooling/socket-temp.ts";
import { checkoutIdentity, deadlineMs, remote } from "./daemon-client.ts";
import { frames } from "./daemon-frames.ts";

const SLOW_REPLY_DELAY_MS = 5_500;
const SHORT_EXPLICIT_TIMEOUT_MS = 250;
const LOST_REPLY_WINDOW_MS = 10_000;

function probeMutate(id: number): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "mutate",
    params: { command: "probe", argv: [`--idempotency-key=slow-${id}`] },
  });
}

function fastQuery(id: number): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "query",
    params: { command: "severity" },
  });
}

function fastMutate(id: number): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "mutate",
    params: { command: "log", argv: [`--idempotency-key=fast-${id}`] },
  });
}

function okResult(id: number, stdout: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    result: { status: 0, stdout, stderr: "" },
  });
}

type MockBehavior = {
  lane2TimeoutMs?: number;
  delayMs?: number;
  dropReply?: boolean;
};

async function withMockDaemon(
  t: TestContext,
  behavior: (request: unknown) => MockBehavior,
): Promise<{
  runtimeDir: string;
  identity: ReturnType<typeof checkoutIdentity>;
}> {
  const runtimeDir = realpathSync(mkdtempSync(socketTempPrefix("ao-deadline-")));
  const aoDir = `${runtimeDir}/ao`;
  mkdirSync(aoDir, { mode: 0o700 });
  const sockPath = `${aoDir}/d.sock`;
  const identity = checkoutIdentity(process.cwd());
  const timers = new Set<NodeJS.Timeout>();
  const sockets = new Set<Socket>();

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    void (async () => {
      for await (const line of frames(socket)) {
        const parsed: unknown = JSON.parse(line);
        if (
          parsed !== null &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          (parsed as Record<string, unknown>).method === "daemon.hello"
        ) {
          const mode = behavior(parsed);
          const result: Record<string, unknown> = {
            ...identity,
            pid: process.pid,
            ts_backend: true,
            ...(mode.lane2TimeoutMs === undefined ? {} : { lane2_timeout_ms: mode.lane2TimeoutMs }),
          };
          socket.write(JSON.stringify({ jsonrpc: "2.0", id: 0, result }) + "\n");
          continue;
        }
        const mode = behavior(parsed);
        if (mode.dropReply === true) continue;
        const replyLine = Array.isArray(parsed)
          ? JSON.stringify(
              parsed.map((item: { id: number }) => ({
                jsonrpc: "2.0",
                id: item.id,
                result: { status: 0, stdout: `batch:${item.id}`, stderr: "" },
              })),
            )
          : okResult((parsed as { id: number }).id, "ok");
        const send = () => {
          if (!socket.destroyed) socket.end(replyLine + "\n");
        };
        if (mode.delayMs !== undefined && mode.delayMs > 0) {
          const timer = setTimeout(() => {
            timers.delete(timer);
            send();
          }, mode.delayMs);
          timer.unref();
          timers.add(timer);
        } else {
          send();
        }
      }
    })().catch(() => {
      socket.destroy();
    });
  });

  server.listen(sockPath);
  await once(server, "listening");
  t.after(async () => {
    for (const timer of timers) clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(runtimeDir, { recursive: true, force: true });
  });
  return { runtimeDir, identity };
}

function sendWithEnv(
  runtimeDir: string,
  identity: ReturnType<typeof checkoutIdentity>,
  raw: string,
  timeout?: number,
): Promise<string | undefined> {
  const prev = process.env.XDG_RUNTIME_DIR;
  const prevLane2 = process.env.AO_LANE2_TIMEOUT_MS;
  process.env.XDG_RUNTIME_DIR = runtimeDir;
  delete process.env.AO_LANE2_TIMEOUT_MS;
  try {
    return remote(raw, identity, undefined, timeout);
  } finally {
    if (prev === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = prev;
    if (prevLane2 === undefined) delete process.env.AO_LANE2_TIMEOUT_MS;
    else process.env.AO_LANE2_TIMEOUT_MS = prevLane2;
  }
}

await test("slow-io survives >5s delay while fast commands, explicit timeouts, and lost replies still enforce deadlines", async (t) => {
  const slowPeer = await withMockDaemon(t, (req) => {
    if (
      req !== null &&
      typeof req === "object" &&
      !Array.isArray(req) &&
      (req as Record<string, unknown>).method === "daemon.hello"
    )
      return { lane2TimeoutMs: 30_000 };
    return { delayMs: SLOW_REPLY_DELAY_MS };
  });
  const legacyPeer = await withMockDaemon(t, () => ({ delayMs: SLOW_REPLY_DELAY_MS }));
  const lostSlowPeer = await withMockDaemon(t, (req) => {
    if (
      req !== null &&
      typeof req === "object" &&
      !Array.isArray(req) &&
      (req as Record<string, unknown>).method === "daemon.hello"
    )
      return { lane2TimeoutMs: 1_000 };
    return { dropReply: true, delayMs: LOST_REPLY_WINDOW_MS };
  });
  const mixedBatch = JSON.stringify([JSON.parse(fastQuery(10)), JSON.parse(probeMutate(11))]);

  const [slowReply, legacySlowReply, batchReply, fastQ, fastM, explicitTimeout, lostSlow] =
    await Promise.all([
      sendWithEnv(slowPeer.runtimeDir, slowPeer.identity, probeMutate(1)),
      sendWithEnv(legacyPeer.runtimeDir, legacyPeer.identity, probeMutate(2)),
      sendWithEnv(slowPeer.runtimeDir, slowPeer.identity, mixedBatch),
      sendWithEnv(slowPeer.runtimeDir, slowPeer.identity, fastQuery(3)),
      sendWithEnv(slowPeer.runtimeDir, slowPeer.identity, fastMutate(4)),
      sendWithEnv(
        slowPeer.runtimeDir,
        slowPeer.identity,
        probeMutate(5),
        SHORT_EXPLICIT_TIMEOUT_MS,
      ),
      sendWithEnv(lostSlowPeer.runtimeDir, lostSlowPeer.identity, probeMutate(6)),
    ]);

  assert.equal(deadlineMs, 5000);
  assert.deepEqual(JSON.parse(slowReply ?? "null"), JSON.parse(okResult(1, "ok")));
  assert.deepEqual(JSON.parse(legacySlowReply ?? "null"), JSON.parse(okResult(2, "ok")));
  assert.deepEqual(JSON.parse(batchReply ?? "null"), [
    JSON.parse(okResult(10, "batch:10")),
    JSON.parse(okResult(11, "batch:11")),
  ]);
  assert.equal(fastQ, undefined);
  assert.ok(
    fastM?.includes("Mutation outcome unknown after lost daemon reply") === true,
    fastM ?? "undefined",
  );
  assert.ok(
    explicitTimeout?.includes("Mutation outcome unknown after lost daemon reply") === true,
    explicitTimeout ?? "undefined",
  );
  assert.ok(
    lostSlow?.includes("Mutation outcome unknown after lost daemon reply") === true,
    lostSlow ?? "undefined",
  );
});

await test("real daemon advertises lane2_timeout_ms on daemon.hello and daemon.health", async (t) => {
  const { dir, start } = isolate(t);
  writeFileSync(dir + "/assets.yaml", "preferences:\n  daemon:\n    mode: on\n");
  process.env.AO_DAEMON_BACKEND = "ts";
  process.env.AO_LANE2_TIMEOUT_MS = "12000";
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
  const identity = checkoutIdentity(dir + "/engine");
  const healthRaw = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "daemon.health" });
  const helloRaw = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "daemon.hello", ...identity });
  const health = JSON.parse((await remote(healthRaw, identity)) ?? "null") as {
    result?: { lane2_timeout_ms?: number };
  };
  const hello = JSON.parse((await remote(helloRaw, identity)) ?? "null") as {
    result?: { lane2_timeout_ms?: number };
  };
  assert.equal(health.result?.lane2_timeout_ms, 12_000);
  assert.equal(hello.result?.lane2_timeout_ms, 12_000);
});
