import assert from "node:assert/strict";
import { once } from "node:events";
import process from "node:process";
import test, { type TestContext } from "node:test";

import { client, isolate } from "../../tooling/daemon-fixture.ts";

// No network: the daemon either has the observer off or finds no forge credential.
async function reconcileThroughDaemon(t: TestContext, env: Record<string, string | undefined>) {
  const { dir, start } = isolate(t);
  process.env = {
    ...process.env,
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    ...env,
  };
  const { remote } = await client(dir);
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10_000) });
  const frame = {
    jsonrpc: "2.0",
    id: 9,
    method: "daemon.fleet.reconcile",
    params: { wanted: { "org/app": [1, 2] }, timeoutMs: 2_000 },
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
