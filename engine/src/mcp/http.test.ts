import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { record } from "../contracts.ts";
import { storeReport } from "../receipt-archive.ts";
import { serveMcp, transportEnabled } from "./http.ts";
import { createHandler } from "./server.ts";

const env = { AO_MCP_OUTPUT_DIR: "/tmp/ao-http-test" };
const version = "2026-07-28";
const meta = { _meta: { "io.modelcontextprotocol/protocolVersion": version } };
const send = (): Promise<unknown> => Promise.resolve({});
async function call(body: unknown, headers: Record<string, string>) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const reply = await serveMcp(headers, raw, send, env, "9.9.9");
  assert.ok(reply !== undefined);
  return reply;
}
const listing = { jsonrpc: "2.0", id: 1, method: "tools/list", params: meta };
const listed = { "mcp-method": "tools/list", "mcp-protocol-version": version };

function code(reply: { body: string }): unknown {
  const parsed: unknown = JSON.parse(reply.body);
  return record(parsed) && record(parsed.error) ? parsed.error.code : undefined;
}

await test("a matching Mcp-Method serves the same tools list as stdio", async () => {
  const reply = await call(listing, listed);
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
    params: { name: "orch_query", arguments: { op: "guide" }, ...meta },
  };
  const good = {
    "mcp-method": "tools/call",
    "mcp-name": "orch_query",
    "mcp-protocol-version": version,
  };
  for (const headers of [
    { ...good, "mcp-name": "orch_mutate" },
    { ...good, "mcp-method": "tools/list" },
    { "mcp-method": "tools/call", "mcp-protocol-version": version },
    { ...good, "mcp-protocol-version": "2025-11-25" },
    { "mcp-method": "tools/call", "mcp-name": "orch_query" },
  ]) {
    const reply = await call(named, headers);
    assert.equal(reply.status, 400);
    assert.equal(code(reply), -32020);
  }
  const bare = await call({ jsonrpc: "2.0", id: 3, method: "tools/list" }, listed);
  assert.equal(bare.status, 400);
  assert.equal(code(bare), -32020);
});

await test("Mcp-Name may arrive base64 encoded", async () => {
  const uri = "orch://guides/review";
  const body = { jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri, ...meta } };
  const encoded = `=?base64?${Buffer.from(uri).toString("base64")}?=`;
  const headers = { "mcp-method": "resources/read", "mcp-protocol-version": version };
  assert.equal((await call(body, { ...headers, "mcp-name": encoded })).status, 200);
});

await test("server/discover accepts no version header or a supported one, never a foreign one", async () => {
  const body = { jsonrpc: "2.0", id: 5, method: "server/discover" };
  const base = { "mcp-method": "server/discover" };
  assert.equal((await call(body, base)).status, 200);
  assert.equal((await call(body, { ...base, "mcp-protocol-version": version })).status, 200);
  const foreign = await call(body, { ...base, "mcp-protocol-version": "1990-01-01" });
  assert.equal(foreign.status, 400);
  assert.equal(code(foreign), -32020);
});

await test("a request without an id is refused before dispatch", async () => {
  const body = {
    jsonrpc: "2.0",
    method: "tools/call",
    params: { name: "orch_query", arguments: { op: "history" }, ...meta },
  };
  const reply = await call(body, {
    "mcp-method": "tools/call",
    "mcp-name": "orch_query",
    "mcp-protocol-version": version,
  });
  assert.equal(reply.status, 400);
  assert.equal(code(reply), -32600);
});

await test("notifications answer 202, bad bodies 400 and unknown methods 404", async () => {
  const note = await call(
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { "mcp-method": "notifications/initialized" },
  );
  assert.deepEqual(note, { status: 202, body: "" });
  const broken = await call("{nope", listed);
  assert.equal(broken.status, 400);
  assert.equal(code(broken), -32700);
  const missing = await call(
    { jsonrpc: "2.0", id: 3, method: "nope/nope", params: meta },
    { "mcp-method": "nope/nope", "mcp-protocol-version": version },
  );
  assert.equal(missing.status, 404);
});

await test("AO_MCP_TRANSPORT=stdio switches the HTTP route off", () => {
  assert.equal(transportEnabled({ AO_MCP_TRANSPORT: "stdio" }), false);
  assert.equal(transportEnabled({}), true);
});

await test("a request whose method is not a string is a 400, not a server error", async () => {
  const reply = await call({ jsonrpc: "2.0", method: { toString: 0 } }, listed);
  assert.equal(reply.status, 400);
});

await test("HTTP replies match stdio byte for byte across valid, error, and env-change cases", async () => {
  const stdio = createHandler({
    send,
    version: "9.9.9",
    enabled: true,
    byteBudget: 16_384,
    outputDir: env.AO_MCP_OUTPUT_DIR,
  });
  const cases: [string, Record<string, string>, string, number][] = [
    ["tools_list", listed, JSON.stringify(listing), 200],
    [
      "guide_ok",
      { "mcp-method": "tools/call", "mcp-name": "orch_query", "mcp-protocol-version": version },
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "orch_query", arguments: { op: "guide", topic: "quota-errors" }, ...meta },
      }),
      200,
    ],
    [
      "guide_unknown",
      { "mcp-method": "tools/call", "mcp-name": "orch_query", "mcp-protocol-version": version },
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "orch_query", arguments: { op: "guide", topic: "nope" }, ...meta },
      }),
      200,
    ],
    [
      "resource_guide",
      {
        "mcp-method": "resources/read",
        "mcp-name": "orch://guides/escalation",
        "mcp-protocol-version": version,
      },
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "resources/read",
        params: { uri: "orch://guides/escalation", ...meta },
      }),
      200,
    ],
    ["malformed", listed, "{nope", 400],
    [
      "unknown_method",
      { "mcp-method": "nope/nope", "mcp-protocol-version": version },
      JSON.stringify({ jsonrpc: "2.0", id: 5, method: "nope/nope", params: meta }),
      404,
    ],
    [
      "bad_version",
      { "mcp-method": "tools/list", "mcp-protocol-version": "2025-11-25" },
      JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/list",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2025-11-25" } },
      }),
      400,
    ],
  ];
  for (const [label, headers, raw, status] of cases) {
    const httpReply = await serveMcp(headers, raw, send, env, "9.9.9");
    const stdioReply = await stdio(raw);
    assert.deepEqual(
      httpReply,
      { status, body: stdioReply === undefined ? "" : stdioReply + "\n" },
      label,
    );
  }
  // Changing AO_MCP between calls on the same process must take effect immediately.
  const disabledReply = await serveMcp(
    listed,
    JSON.stringify(listing),
    send,
    { ...env, AO_MCP: "0" },
    "9.9.9",
  );
  assert.ok(disabledReply !== undefined);
  assert.equal(disabledReply.status, 200);
  const parsed: unknown = JSON.parse(disabledReply.body);
  assert.ok(record(parsed) && record(parsed.result) && Array.isArray(parsed.result.tools));
  assert.equal(parsed.result.tools.length, 0);
});

await test("in-process HOME and XDG_STATE_HOME changes take effect on the next MCP HTTP call", async (t) => {
  const firstHome = mkdtempSync(join(tmpdir(), "ao-http-home-a-"));
  const secondHome = mkdtempSync(join(tmpdir(), "ao-http-home-b-"));
  const origHome = process.env.HOME;
  const origXdg = process.env.XDG_STATE_HOME;
  t.after(() => {
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = origXdg;
    rmSync(firstHome, { recursive: true, force: true });
    rmSync(secondHome, { recursive: true, force: true });
  });
  const storeDir = join(firstHome, ".local/state/agent-orchestration/mcp-output");
  const { sha256 } = storeReport(storeDir, Buffer.from("saved-output-bytes"));
  const outHeaders = {
    "mcp-method": "tools/call",
    "mcp-name": "orch_query",
    "mcp-protocol-version": version,
  };
  const outBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "orch_query", arguments: { op: "output", sha256 }, ...meta },
  });
  const readStatus = async (runEnv: NodeJS.ProcessEnv): Promise<unknown> => {
    const reply = await serveMcp(outHeaders, outBody, send, runEnv, "9.9.9");
    assert.ok(reply !== undefined);
    const parsed: unknown = JSON.parse(reply.body);
    assert.ok(record(parsed) && record(parsed.result) && record(parsed.result.structuredContent));
    return parsed.result.structuredContent.status;
  };

  // HOME change with XDG_STATE_HOME absent.
  process.env.HOME = firstHome;
  delete process.env.XDG_STATE_HOME;
  assert.equal(await readStatus(process.env), 0);
  process.env.HOME = secondHome;
  assert.equal(await readStatus(process.env), 1);

  // XDG_STATE_HOME absent -> "" must not reuse the cached directory.
  process.env.HOME = firstHome;
  delete process.env.XDG_STATE_HOME;
  assert.equal(await readStatus(process.env), 0);
  process.env.XDG_STATE_HOME = "";
  assert.equal(await readStatus(process.env), 1);
});
