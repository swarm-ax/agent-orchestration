import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import process from "node:process";
import test, { type TestContext } from "node:test";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import { client as udsClient, isolate, mutation } from "../../tooling/daemon-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { record } from "../contracts.ts";
import { runtimePath, socketPath } from "../daemon-checkout.ts";

interface Runtime {
  http_url: string;
  token: string;
}

const version = "2026-07-28";
const fleet = "orch://fleet/exceptions";
const ours = "orch://leases/o%2Fr";
const theirs = "orch://leases/other";

async function launch(t: TestContext, patch?: (dir: string) => void) {
  const { dir, start } = isolate(t);
  patch?.(dir);
  const child = start("60", "0");
  await once(child.stdout, "data", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
  const data = JSON.parse(readFileSync(runtimePath(socketPath()), "utf8")) as Runtime;
  return { dir, data };
}

async function connect(t: TestContext, data: Runtime) {
  const sdk = new Client(
    { name: "listen", version: "1" },
    { versionNegotiation: { mode: { pin: version } } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(data.http_url), {
    requestInit: { headers: { Authorization: "Bearer " + data.token } },
  });
  await sdk.connect(transport);
  t.after(() => sdk.close());
  const updates: { uri: string; meta: unknown }[] = [];
  sdk.setNotificationHandler("notifications/resources/updated", (note) => {
    updates.push({ uri: note.params.uri, meta: note.params._meta });
  });
  return { sdk, updates };
}

function post(data: Runtime, headers: Record<string, string>): Promise<number | undefined> {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "subscriptions/listen",
    params: {
      _meta: { "io.modelcontextprotocol/protocolVersion": version },
      notifications: { resourceSubscriptions: [fleet] },
    },
  });
  return new Promise((resolve, reject) => {
    const req = request(
      data.http_url,
      { method: "POST", headers: { "Content-Type": "application/json", ...headers }, agent: false },
      (res) => {
        resolve(res.statusCode);
        res.destroy();
      },
    );
    req.once("error", reject);
    req.end(body);
  });
}

await test("a committed write invalidates matching URIs on the SDK listen stream", async (t) => {
  const { dir, data } = await launch(t);
  const { sdk, updates } = await connect(t, data);
  assert.equal(sdk.getServerCapabilities()?.resources?.subscribe, true);
  const subscription = await sdk.listen({ resourceSubscriptions: [ours, theirs, fleet] });
  assert.deepEqual(subscription.honoredFilter, { resourceSubscriptions: [ours, theirs, fleet] });
  const write = JSON.parse(mutation(dir + "/ledger")) as { params: { argv: string[] } };
  write.params.argv.push("--repo", "o/r");
  const { remote } = await udsClient(dir);
  const reply = await remote(JSON.stringify(write));
  assert.ok(reply?.includes('"status":0') === true, reply);
  const deadline = Date.now() + 5000;
  while (updates.length < 2 && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(updates.map((update) => update.uri).sort(), [fleet, ours]);
  const seq = updates.map(({ meta }) => {
    assert.ok(record(meta));
    assert.equal(typeof meta["orch/seq"], "number");
    return meta["orch/seq"];
  });
  assert.equal(seq[0], seq[1], "both invalidations belong to the same committed write");
  await subscription.close();
});

await test("a listen stream outlives the per-request HTTP deadline", async (t) => {
  const { data } = await launch(t, (dir) => {
    const source = dir + "/engine/src/daemon-client.ts";
    const code = readFileSync(source, "utf8");
    writeFileSync(source, code.replace("deadlineMs = 5000", "deadlineMs = 250"));
  });
  const { sdk } = await connect(t, data);
  const subscription = await sdk.listen({ resourceSubscriptions: [fleet] });
  const ended = await Promise.race([
    subscription.closed.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 800)),
  ]);
  assert.equal(ended, false);
  await subscription.close();
});

await test("listen keeps the bearer, Origin and header checks", async (t) => {
  const { data } = await launch(t);
  const auth = {
    Authorization: "Bearer " + data.token,
    "Mcp-Method": "subscriptions/listen",
    "MCP-Protocol-Version": version,
  };
  assert.equal(await post(data, auth), 200);
  assert.equal(await post(data, { ...auth, Authorization: "" }), 401);
  assert.equal(await post(data, { ...auth, Origin: "http://evil.test" }), 403);
  assert.equal(await post(data, { ...auth, Host: "evil.test" }), 403);
  assert.equal(await post(data, { ...auth, "MCP-Protocol-Version": "2025-11-25" }), 400);
  assert.equal(await post(data, { ...auth, "Mcp-Method": "tools/list" }), 400);
});

await test("AO_MCP_TRANSPORT=stdio refuses listen like every MCP request", async (t) => {
  const { data } = await launch(t, () => {
    process.env.AO_MCP_TRANSPORT = "stdio";
  });
  const headers = {
    Authorization: "Bearer " + data.token,
    "Mcp-Method": "subscriptions/listen",
    "MCP-Protocol-Version": version,
  };
  assert.equal(await post(data, headers), 404);
});
