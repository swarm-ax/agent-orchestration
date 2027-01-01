import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import process from "node:process";
import test, { type TestContext } from "node:test";

import { client, isolate } from "../../tooling/daemon-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";

/**
 * The caller's environment without its AO_FLEET_* settings, then the case's own: every case
 * starts from the observer defaults (#1515 review R2-1).
 */
function caseEnv(env: Record<string, string | undefined>) {
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("AO_FLEET_"));
  return { ...Object.fromEntries(inherited), GH_TOKEN: undefined, GITHUB_TOKEN: undefined, ...env };
}

/** Polls until done() holds, failing with message after ms instead of waiting forever. */
async function until(done: () => boolean, ms: number, message: string) {
  for (let waited = 0; !done(); waited += 20) {
    if (waited >= ms) assert.fail(message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

void test("until fails with its message at its deadline", async () => {
  await assert.rejects(
    until(() => false, 100, "never"),
    { message: "never" },
  );
});

// No network: the daemon either has the observer off or finds no forge credential.
async function reconcileThroughDaemon(
  t: TestContext,
  env: Record<string, string | undefined>,
  idle = "60",
  timeoutMs = 2_000,
) {
  const { dir, start } = isolate(t);
  process.env = caseEnv(env);
  const { remote } = await client(dir);
  const child = start(idle);
  await once(child.stdout, "data", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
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

/**
 * A daemon whose forge reads hang until aborted. A preloaded fetch records each read and each
 * abort, since Node's fetch keeps a pending socket open after an abort and a hung proxy would
 * hide whether the daemon aborted the read at all.
 */
async function daemonWith(t: TestContext, env: Record<string, string | undefined>, idle = "60") {
  const { dir, start } = isolate(t);
  const log = join(dir, "forge.log");
  const preload = join(dir, "held-fetch.mjs");
  writeFileSync(
    preload,
    [
      'import { appendFileSync } from "node:fs";',
      "globalThis.fetch = (_, init) => {",
      `  appendFileSync(${JSON.stringify(log)}, "sent\\n");`,
      "  return new Promise((_, reject) => {",
      '    init.signal.addEventListener("abort", () => {',
      `      appendFileSync(${JSON.stringify(log)}, "aborted\\n");`,
      "      reject(init.signal.reason);",
      "    });",
      "  });",
      "};",
    ].join("\n"),
  );
  process.env = caseEnv({ GH_TOKEN: "test-token", NODE_OPTIONS: `--import=${preload}`, ...env });
  const { remote } = await client(dir);
  const child = start(idle);
  await once(child.stdout, "data", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
  const seen = () => {
    const lines = existsSync(log) ? readFileSync(log, "utf8").split("\n") : [];
    return {
      sent: lines.filter((line) => line === "sent").length,
      aborted: lines.filter((line) => line === "aborted").length,
    };
  };
  const reconcile = (repo: string, timeoutMs: number, leaveAfterMs?: number) =>
    remote(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "daemon.fleet.reconcile",
        params: { wanted: { [repo]: [1] }, timeoutMs },
      }),
      leaveAfterMs === undefined
        ? undefined
        : (path) => {
            const socket = connect(path);
            setTimeout(() => socket.destroy(), leaveAfterMs);
            return socket;
          },
    ).catch(() => undefined);
  return { child, reconcile, seen };
}

// #1515 review F2: AO_FLEET_OBSERVER_CAPACITY=1 is valid, so the daemon starts and idles out (0).
void test("a 1-token observer setting never stops the daemon from starting", async (t) => {
  const { child } = await daemonWith(
    t,
    { AO_FLEET_OBSERVER: "off", AO_FLEET_OBSERVER_CAPACITY: "1" },
    "1",
  );
  const [code] = (await once(child, "close", {
    signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS),
  })) as [number];
  assert.equal(code, 0, child.errors);
});

void test("with the observer on, a 1-token observer answers reconcile with fallback", async (t) => {
  const reply = await reconcileThroughDaemon(t, {
    GH_TOKEN: "test-token",
    AO_FLEET_OBSERVER_CAPACITY: "1",
  });
  assert.deepEqual(reply.result, { fallback: true, reason: "observer-capacity" });
});

// #1515 review F1: with one read in flight at a time, a client that disconnects gives the slot to
// the next client at once, so the next client's read is sent within its own 300 ms.
void test("a client that disconnects frees its read for the next client", async (t) => {
  const { reconcile, seen } = await daemonWith(t, { AO_FLEET_OBSERVER_CONCURRENCY: "1" });
  await reconcile("o/a", 2_500, 350);
  // The daemon sees the close a moment after the client: wait up to 1 s, well before A's 2.5 s.
  await until(() => seen().aborted > 0, 1_000, "A's read is not aborted when A leaves");
  assert.deepEqual(seen(), { sent: 1, aborted: 1 });
  await reconcile("o/b", 300);
  assert.deepEqual(seen(), { sent: 2, aborted: 2 }, "B's read is sent, then ends at B's deadline");
});

// #1515 review F1: SIGTERM stops an in-flight reconcile, so the daemon exits without waiting
// for the caller's reconcile deadline.
void test("SIGTERM ends an in-flight reconcile at once", async (t) => {
  const { child, reconcile, seen } = await daemonWith(t, {});
  void reconcile("o/a", 60_000);
  await until(() => seen().sent > 0, 5_000, "no forge read within 5 s: check the daemon's errors");
  const closed = once(child, "close", { signal: AbortSignal.timeout(10_000) }); // timeout-contract: stop before the in-flight 60-second caller deadline
  child.kill("SIGTERM");
  await closed;
  assert.equal(child.exitCode, 0, child.errors);
  assert.deepEqual(seen(), { sent: 1, aborted: 1 });
});

// #1515 review R2-1: the helpers pin the observer settings, so a caller's AO_FLEET_* environment
// (the observer off, a 1-token bucket) can neither change an answer nor hang a test.
void test("the daemon helpers ignore the caller's AO_FLEET_* settings", async (t) => {
  const saved = process.env;
  const hostile = { ...saved, AO_FLEET_OBSERVER: "off", AO_FLEET_OBSERVER_CAPACITY: "1" };
  process.env = hostile;
  const reply = await reconcileThroughDaemon(t, {});
  process.env = hostile; // each helper starts from the caller's environment
  const { reconcile, seen } = await daemonWith(t, {});
  t.after(() => (process.env = saved)); // after the helpers' own restores, which run first
  assert.deepEqual(reply.result, { fallback: true, reason: "no-forge-token" });
  await reconcile("o/a", 300);
  assert.equal(seen().sent, 1, "the read is sent with the default observer settings");
});
