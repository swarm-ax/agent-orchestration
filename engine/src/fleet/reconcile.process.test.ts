import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import process from "node:process";
import test, { type TestContext } from "node:test";

import { client, isolate } from "../../tooling/daemon-fixture.ts";

// No network: the daemon either has the observer off or finds no forge credential.
async function reconcileThroughDaemon(
  t: TestContext,
  env: Record<string, string | undefined>,
  idle = "60",
  timeoutMs = 2_000,
) {
  const { dir, start } = isolate(t);
  process.env = {
    ...process.env,
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    ...env,
  };
  const { remote } = await client(dir);
  const child = start(idle);
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10_000) });
  const frame = {
    jsonrpc: "2.0",
    id: 9,
    method: "daemon.fleet.reconcile",
    params: { wanted: { "org/app": [1, 2] }, timeoutMs },
  };
  const reply = await remote(JSON.stringify(frame));
  assert.ok(reply !== undefined);
  return JSON.parse(reply) as { id: number; result?: unknown; error?: unknown };
}

void test("the daemon awaits the async reconcile route: observer kill switch", async (t) => {
  assert.deepEqual(await reconcileThroughDaemon(t, { AO_FLEET_OBSERVER: "off" }), {
    jsonrpc: "2.0",
    id: 9,
    result: { fallback: true, reason: "observer-off" },
  });
});

void test("the daemon answers fallback when no forge credential is available", async (t) => {
  assert.deepEqual((await reconcileThroughDaemon(t, {})).result, {
    fallback: true,
    reason: "no-forge-token",
  });
});

void test("an in-flight reconcile holds the daemon's idle timer until it replies", async (t) => {
  // A local proxy that accepts and never answers: the forge read hangs without network.
  const sockets = new Set<Socket>();
  const proxy = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    proxy.close();
  });
  const address = proxy.address();
  assert.ok(address !== null && typeof address === "object");
  const env = {
    GH_TOKEN: "test-token",
    NODE_USE_ENV_PROXY: "1",
    HTTPS_PROXY: `http://127.0.0.1:${address.port}`,
    NO_PROXY: undefined,
    no_proxy: undefined,
  };
  // The 2.5 s deadline outlasts the 1 s idle exit.
  const reply = await reconcileThroughDaemon(t, env, "1", 2_500);
  assert.partialDeepStrictEqual(reply.result, {
    fallback: false,
    states: {},
    missing: { "org/app": [1, 2] },
    timedOut: true,
  });
  assert.ok(sockets.size > 0, "the forge read went through the proxy");
});
