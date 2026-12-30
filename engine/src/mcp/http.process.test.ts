import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { once } from "node:events";
import { appendFileSync, cpSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import test from "node:test";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import { isolate } from "../../tooling/daemon-fixture.ts";
import { record } from "../contracts.ts";
import { runtimePath, socketPath } from "../daemon-checkout.ts";

interface Runtime {
  http_url: string;
  token: string;
}

async function runtime(child: ReturnType<ReturnType<typeof isolate>["start"]>): Promise<Runtime> {
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  return JSON.parse(readFileSync(runtimePath(socketPath()), "utf8")) as Runtime;
}

function post(
  data: Runtime,
  headers: Record<string, string>,
  body: unknown,
  raw?: Buffer,
): Promise<{ status: number | undefined }> {
  return new Promise((resolve, reject) => {
    const req = request(
      data.http_url,
      { method: "POST", headers: { "Content-Type": "application/json", ...headers }, agent: false },
      (res) => {
        res.resume();
        res.once("end", () => resolve({ status: res.statusCode }));
      },
    );
    req.once("error", reject);
    req.end(raw ?? JSON.stringify(body));
  });
}

const version = "2026-07-28";
const listing = {
  jsonrpc: "2.0",
  id: 1,
  method: "tools/list",
  params: { _meta: { "io.modelcontextprotocol/protocolVersion": version } },
};

await test("the SDK client lists and calls the four tools over stateless HTTP", async (t) => {
  const { start } = isolate(t);
  const data = await runtime(start("60", "0"));
  const client = new Client(
    { name: "conformance", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(data.http_url), {
    requestInit: { headers: { Authorization: "Bearer " + data.token } },
  });
  await client.connect(transport);
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), [
    "orch_batch",
    "orch_mutate",
    "orch_query",
    "orch_step",
  ]);
  assert.ok(JSON.stringify(listed.tools).length / 4 <= 1500);
  const called = await client.callTool({
    name: "orch_query",
    arguments: { op: "history", limit: 1 },
  });
  assert.ok(record(called.structuredContent));
  assert.equal(called.structuredContent.status, 0);
  await client.close();
});

await test("mismatched headers, missing bearer and foreign hosts are refused", async (t) => {
  const { start } = isolate(t);
  const data = await runtime(start("60", "0"));
  const auth = {
    Authorization: "Bearer " + data.token,
    "Mcp-Method": "tools/list",
    "MCP-Protocol-Version": version,
  };
  assert.equal((await post(data, auth, listing)).status, 200);
  assert.equal((await post(data, { ...auth, "Mcp-Method": "tools/call" }, listing)).status, 400);
  assert.equal((await post(data, { "Mcp-Method": "tools/list" }, listing)).status, 401);
  assert.equal((await post(data, { ...auth, Authorization: "Bearer nope" }, listing)).status, 401);
  assert.equal((await post(data, { ...auth, Origin: "http://evil.test" }, listing)).status, 403);
  assert.equal((await post(data, { ...auth, Host: "evil.test" }, listing)).status, 403);
  const bytes = Buffer.concat([
    Buffer.from('{"jsonrpc":"2.0","id":"'),
    Buffer.from([0xff]),
    Buffer.from(
      '","method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"' +
        version +
        '"}}}',
    ),
  ]);
  assert.equal((await post(data, auth, listing, bytes)).status, 400);
});

await test("MCP HTTP handles oversized bodies, unknown topics, malformed JSON and retires on source edits", async (t) => {
  const { dir, start } = isolate(t);
  cpSync(
    "../skills/agent-orchestration/references",
    dir + "/skills/agent-orchestration/references",
    {
      recursive: true,
    },
  );
  const child = start("60", "0");
  const data = await runtime(child);
  const base = {
    Authorization: "Bearer " + data.token,
    "Mcp-Method": "tools/call",
    "Mcp-Name": "orch_query",
    "MCP-Protocol-Version": version,
  };
  const postBody = (headers: Record<string, string>, raw: string) =>
    new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      const req = request(
        data.http_url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          agent: false,
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8").on("data", (c: string) => {
            body += c;
          });
          res.once("end", () => resolve({ status: res.statusCode, body }));
        },
      );
      req.once("error", reject);
      req.end(raw);
    });
  const callGuide = (topic: string) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        _meta: { "io.modelcontextprotocol/protocolVersion": version },
        name: "orch_query",
        arguments: { op: "guide", topic },
      },
    });
  const unknown = await postBody(base, callGuide("nope"));
  assert.equal(unknown.status, 200);
  assert.ok(unknown.body.includes("action: pass topic as one of"));
  const bad = await postBody(base, "{nope");
  assert.equal(bad.status, 400);
  assert.ok(bad.body.includes("-32700"));
  const oversized = await postBody(base, " ".repeat(1024 * 1024 + 1));
  assert.equal(oversized.status, 413);
  const noAuth = await postBody(
    { "Mcp-Method": "tools/call", "Mcp-Name": "orch_query", "MCP-Protocol-Version": version },
    callGuide("quota-errors"),
  );
  assert.equal(noAuth.status, 401);

  const closed = once(child, "close", { signal: AbortSignal.timeout(10000) });
  appendFileSync(dir + "/engine/src/daemon.ts", "\n");
  await closed;
  assert.equal(child.exitCode, 0, child.errors);
  assert.ok(child.errors.includes("Source changed at "));
});

await test("a failing mcp/http.ts import does not stop daemon startup and answers HTTP 502", async (t) => {
  const { dir, start } = isolate(t);
  writeFileSync(dir + "/engine/src/mcp/http.ts", 'throw new Error("boom");\n');
  const child = start("60", "0");
  const data = await runtime(child);
  assert.equal(child.exitCode, null, child.errors);
  const reply = await post(
    data,
    {
      Authorization: "Bearer " + data.token,
      "Mcp-Method": "tools/list",
      "MCP-Protocol-Version": version,
    },
    listing,
  );
  assert.equal(reply.status, 502);
  assert.equal(child.exitCode, null, child.errors);
});
