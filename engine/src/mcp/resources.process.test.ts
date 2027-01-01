import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import test from "node:test";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import { isolate, mutation } from "../../tooling/daemon-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { record } from "../contracts.ts";
import { remote, runtimePath, socketPath } from "../daemon-checkout.ts";

interface Runtime {
  http_url: string;
  token: string;
}

const fleet = "orch://fleet/exceptions";
const plan = "orch://plans/o%2Fr/queue";
const gates = "orch://gates/demo/sample";
const planText = [
  "# Queue",
  "",
  "## Current state",
  "",
  "| ID | Item | State | Needs owner |",
  "| --- | --- | --- | --- |",
  "| a1 | First | en curso | no |",
  "",
].join("\n");

function text(read: { contents: unknown[] }): string {
  const content = read.contents[0];
  assert.ok(record(content) && typeof content.text === "string");
  assert.equal(content.mimeType, "application/json");
  return content.text;
}

await test("an invalidated listen URI re-reads as its orch_query result over HTTP", async (t) => {
  // The checkout itself, not a copy: the copy leaves out references/, which resources/list reads.
  const { dir, start } = isolate(t, false);
  mkdirSync(dir + "/plans");
  writeFileSync(dir + "/plans/queue.md", planText);
  const child = start("60", "0");
  await once(child.stdout, "data", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
  const data = JSON.parse(readFileSync(runtimePath(socketPath()), "utf8")) as Runtime;
  const sdk = new Client(
    { name: "resources", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await sdk.connect(
    new StreamableHTTPClientTransport(new URL(data.http_url), {
      requestInit: { headers: { Authorization: "Bearer " + data.token } },
    }),
  );
  t.after(() => sdk.close());
  const updated: string[] = [];
  sdk.setNotificationHandler("notifications/resources/updated", (note) => {
    updated.push(note.params.uri);
  });
  const listed = await sdk.listResources();
  assert.ok(listed.resources.some((resource) => resource.uri === fleet));
  const subscription = await sdk.listen({ resourceSubscriptions: [fleet, plan, gates] });
  const write = JSON.parse(mutation(dir + "/ledger")) as { params: { argv: string[] } };
  write.params.argv.push("--repo", "o/r");
  const reply = await remote(JSON.stringify(write));
  assert.ok(reply?.includes('"status":0') === true, reply);
  const deadline = Date.now() + 5000;
  // Both invalidations may arrive in separate chunks: wait for every expected URI.
  while (!(updated.includes(fleet) && updated.includes(plan)) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(updated.toSorted(), [fleet, plan]);
  const pairs: [string, Record<string, unknown>][] = [
    [fleet, { op: "board", exceptions: true }],
    [plan, { op: "plan_check", plan: dir + "/plans/queue.md" }],
    [gates, { op: "history", ref: "sample", extra: ["--gates", "--repo=demo"] }],
  ];
  for (const [uri, args] of pairs) {
    const read = text(await sdk.readResource({ uri }));
    const called = await sdk.callTool({ name: "orch_query", arguments: args });
    // Byte-exact: the read's text is the serialized structuredContent, not just equal JSON.
    assert.equal(read, JSON.stringify(called.structuredContent), uri);
    assert.ok(record(called.structuredContent));
    assert.equal(called.structuredContent.status, 0, read);
  }
  await assert.rejects(sdk.readResource({ uri: "orch://leases/o%2Fr" }), (error: unknown) => {
    assert.ok(error instanceof Error && error.message.includes("W3-03"), String(error));
    return true;
  });
  await subscription.close();
});
