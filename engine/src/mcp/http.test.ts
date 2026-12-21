import assert from "node:assert/strict";
import test from "node:test";

import { record } from "../contracts.ts";
import { serveMcp, transportEnabled } from "./http.ts";

const env = { AO_MCP_OUTPUT_DIR: "/tmp/ao-http-test" };
const send = (): Promise<unknown> => Promise.resolve({});
const call = (body: unknown, headers: Record<string, string>, settings = env) =>
  serveMcp(
    headers,
    typeof body === "string" ? body : JSON.stringify(body),
    send,
    settings,
    "9.9.9",
  );
const listing = { jsonrpc: "2.0", id: 1, method: "tools/list" };

function code(reply: { body: string }): unknown {
  const parsed: unknown = JSON.parse(reply.body);
  return record(parsed) && record(parsed.error) ? parsed.error.code : undefined;
}

await test("a matching Mcp-Method serves the same tools list as stdio", async () => {
  const reply = await call(listing, { "mcp-method": "tools/list" });
  assert.equal(reply.status, 200);
  const parsed: unknown = JSON.parse(reply.body);
  assert.ok(record(parsed) && record(parsed.result) && Array.isArray(parsed.result.tools));
  assert.equal(parsed.result.tools.length, 4);
});

await test("header and body disagreements are rejected with 400 before dispatch", async () => {
  const named = {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "orch_query", arguments: { op: "guide" } },
  };
  for (const headers of [
    { "mcp-method": "tools/call" },
    { "mcp-method": "tools/call", "mcp-name": "orch_mutate" },
    { "mcp-method": "tools/list", "mcp-name": "orch_query" },
  ]) {
    const reply = await call(named, headers);
    assert.equal(reply.status, 400);
    assert.equal(code(reply), -32020);
  }
  const versioned = {
    ...listing,
    params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
  };
  const reply = await call(versioned, {
    "mcp-method": "tools/list",
    "mcp-protocol-version": "2025-11-25",
  });
  assert.equal(reply.status, 400);
  assert.equal(code(reply), -32020);
});

await test("notifications answer 202, bad bodies 400 and unknown methods 404", async () => {
  const note = await call(
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { "mcp-method": "notifications/initialized" },
  );
  assert.deepEqual(note, { status: 202, body: "" });
  const broken = await call("{nope", { "mcp-method": "tools/list" });
  assert.equal(broken.status, 400);
  assert.equal(code(broken), -32700);
  const missing = await call(
    { jsonrpc: "2.0", id: 3, method: "nope/nope" },
    { "mcp-method": "nope/nope" },
  );
  assert.equal(missing.status, 404);
});

await test("AO_MCP_TRANSPORT=stdio switches the HTTP route off", () => {
  assert.equal(transportEnabled({ AO_MCP_TRANSPORT: "stdio" }), false);
  assert.equal(transportEnabled({}), true);
});
