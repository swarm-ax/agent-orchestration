import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { record } from "../contracts.ts";
import { createHandler, type ServerOptions } from "./server.ts";

const legacyVersions = ["2025-11-25", "2025-06-18"];
const modernVersions = ["2026-07-28"];

type Json = Record<string, unknown>;

const json = (value: unknown): Json => {
  assert.ok(record(value), "expected an object");
  return value;
};
const rpc = (id: number, method: string, params?: unknown) => ({
  jsonrpc: "2.0",
  id,
  method,
  params,
});
const ok = (status: number, stdout: string, stderr = "") => ({
  jsonrpc: "2.0",
  id: 1,
  result: { status, stdout, stderr },
});

function harness(overrides: Partial<ServerOptions> = {}) {
  const requests: Json[] = [];
  const replies: unknown[] = [];
  const handle = createHandler({
    send: (request) => {
      requests.push(json(request));
      return Promise.resolve(replies.shift());
    },
    version: "9.9.9",
    enabled: true,
    byteBudget: 1024,
    outputDir: mkdtempSync(join(tmpdir(), "mcp-output-")),
    ...overrides,
  });
  const raw = async (message: unknown): Promise<string | undefined> =>
    handle(typeof message === "string" ? message : JSON.stringify(message));
  const call = async (message: unknown): Promise<Json> =>
    json(JSON.parse((await raw(message)) ?? "null"));
  const result = async (method: string, params?: unknown) =>
    json((await call(rpc(1, method, params))).result);
  const error = async (message: unknown) => json((await call(message)).error);
  const tool = async (name: string, args: unknown) => {
    const reply = await result("tools/call", { name, arguments: args });
    return {
      reply,
      structured: json(reply.structuredContent),
      text: String(json((reply.content as unknown[])[0]).text),
    };
  };
  return { raw, result, error, tool, requests, replies };
}

await test("legacy clients negotiate through initialize", async () => {
  const { raw, result } = harness();
  for (const asked of legacyVersions) {
    assert.deepEqual(await result("initialize", { protocolVersion: asked }), {
      protocolVersion: asked,
      capabilities: { tools: { listChanged: true }, resources: {} },
      serverInfo: { name: "orch", version: "9.9.9" },
    });
  }
  assert.equal(
    (await result("initialize", { protocolVersion: "1999-01-01" })).protocolVersion,
    legacyVersions[0],
  );
  assert.equal(await raw({ jsonrpc: "2.0", method: "notifications/initialized" }), undefined);
  assert.deepEqual(await result("ping"), {});
});

await test("modern clients discover and get stamped results", async () => {
  const { result, error } = harness();
  assert.deepEqual(await result("server/discover"), {
    supportedVersions: modernVersions,
    capabilities: { tools: { listChanged: true }, resources: {} },
    resultType: "complete",
    ttlMs: 0,
    cacheScope: "private",
    _meta: { "io.modelcontextprotocol/serverInfo": { name: "orch", version: "9.9.9" } },
  });
  const params = { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } };
  const listed = await result("tools/list", params);
  assert.deepEqual(
    [listed.resultType, listed.ttlMs, listed.cacheScope],
    ["complete", 0, "private"],
  );
  const pong = await result("ping", params);
  assert.equal(pong.resultType, "complete");
  assert.equal("ttlMs" in pong, false);
  assert.deepEqual(
    await error(
      rpc(4, "tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2030-01-01" } }),
    ),
    {
      code: -32022,
      message: "Unsupported protocol version",
      data: { supported: modernVersions, requested: "2030-01-01" },
    },
  );
});

await test("malformed messages get JSON-RPC errors and notifications stay silent", async () => {
  const { raw, error } = harness();
  assert.deepEqual(await error("{"), { code: -32700, message: "Parse error" });
  assert.deepEqual(await error([]), { code: -32600, message: "Invalid Request" });
  assert.deepEqual(await error({ jsonrpc: "2.0", id: {}, method: "ping" }), {
    code: -32600,
    message: "Invalid Request",
  });
  assert.deepEqual(await error(rpc(1, "missing")), { code: -32601, message: "Method not found" });
  assert.deepEqual(await error(rpc(2, "tools/call", { arguments: {} })), {
    code: -32602,
    message: "Invalid params: pass name and arguments",
  });
  assert.equal(await raw({ jsonrpc: "2.0", method: "missing" }), undefined);
});

await test("tools/list stays inside the 1.5k token budget with the top 13 inline", async () => {
  const { result } = harness();
  const tools = (await result("tools/list")).tools as Json[];
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["orch_query", "orch_step", "orch_mutate", "orch_batch"],
  );
  const inline = new Set(
    tools.flatMap((tool) => {
      const properties = json(json(tool.inputSchema).properties);
      return record(properties.op) ? (properties.op.enum as string[]) : [];
    }),
  );
  const top13 = ["item", "log", "select", "plan_check", "check", "review_round", "policy", "board"];
  for (const name of [...top13, "escalate", "probe", "tick", "retro_check", "land_check"]) {
    assert.ok(inline.has(name), name);
  }
  assert.ok(Buffer.byteLength(JSON.stringify(tools)) / 4 <= 1500);
});

await test("a tool call becomes one dispatcher request and a bounded result", async () => {
  const { tool, requests, replies } = harness();
  replies.push(ok(0, "policy: x\nline two\n"));
  const small = await tool("orch_query", { op: "policy", repo: "." });
  assert.deepEqual(requests, [
    { jsonrpc: "2.0", id: 1, method: "mutate", params: { command: "policy", argv: ["--repo=."] } },
  ]);
  assert.deepEqual(small.structured, { op: "policy", status: 0, stdout: "policy: x\nline two\n" });
  assert.equal(small.text, "policy: x");
  assert.equal(small.reply.isError, false);
  replies.push(ok(0, "é".repeat(2000), "e".repeat(2000)));
  const { structured } = await tool("orch_query", { op: "check" });
  assert.equal(Buffer.byteLength(String(structured.stdout)), 1024);
  assert.equal(Buffer.byteLength(String(structured.stderr)), 1024);
  assert.deepEqual([structured.truncated, structured.omitted_bytes], [true, 2976 + 976]);
  assert.equal(String(structured.stdout_sha256).length, 64);
  assert.notEqual(structured.stdout_sha256, structured.stderr_sha256);
});

await test("query ops use the read-only RPC and keyed writes carry their key", async () => {
  const { tool, requests, replies } = harness();
  replies.push(ok(0, ""), ok(0, ""));
  await tool("orch_query", { op: "plan_check", plan: "q.md" });
  await tool("orch_mutate", {
    op: "item",
    plan: "q",
    item: "A",
    state: "done",
    idempotency_key: "k9",
  });
  assert.deepEqual(
    requests.map((request) => [request.method, json(request.params).argv]),
    [
      ["query", ["q.md"]],
      ["mutate", ["q", "A", "--state=done", "--idempotency-key=k9"]],
    ],
  );
});

await test("holds are results; dispatcher failures and bad input are tool errors", async () => {
  const { tool, replies } = harness();
  replies.push(ok(3, "hold\naction: ask the owner\n"));
  const hold = await tool("orch_step", { op: "select" });
  assert.equal(hold.reply.isError, false);
  assert.equal(hold.text, "action: ask the owner");
  replies.push(ok(1, "action: fix input\n"));
  assert.equal((await tool("orch_step", { op: "select" })).reply.isError, true);
  replies.push({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Invalid params" } });
  const failed = await tool("orch_step", { op: "select" });
  assert.deepEqual([failed.reply.isError, failed.text], [true, "Invalid params"]);
  replies.push("garbage");
  assert.ok(
    (await tool("orch_step", { op: "select" })).text.startsWith(
      "action: the dispatcher reply was invalid",
    ),
  );
  assert.equal((await tool("nope", {})).reply.isError, true);
  assert.ok(
    (await tool("orch_step", { op: "board" })).text.startsWith("action: pass op as one of select"),
  );
});

await test("a transport failure tells the agent to check history before retrying", async () => {
  const { tool } = harness({ send: () => Promise.reject(new Error("timeout")) });
  const failed = await tool("orch_mutate", { op: "log", event: "select", idempotency_key: "k" });
  assert.equal(failed.reply.isError, true);
  assert.ok(
    failed.text.startsWith("action: the call did not finish; check history with orch_query"),
  );
});

await test("orch_batch runs in order and stops at the first hold", async () => {
  const { tool, requests, replies } = harness();
  const ops = [
    { tool: "orch_query", op: "check" },
    { tool: "orch_step", op: "select" },
    { tool: "orch_query", op: "probe" },
  ];
  replies.push(ok(0, "a"), ok(3, "hold"), ok(0, "c"));
  const stopped = (await tool("orch_batch", { ops })).structured;
  assert.deepEqual(
    [stopped.status, (stopped.results as unknown[]).length, requests.length],
    [3, 2, 2],
  );
  replies.push(ok(0, "a"), ok(3, "hold"), ok(0, "c"));
  const all = (await tool("orch_batch", { ops, continue_on_hold: true })).structured;
  assert.equal((all.results as unknown[]).length, 3);
  for (const bad of [{}, { ops: [] }, { ops: Array.from({ length: 17 }, () => ops[0]) }]) {
    assert.equal((await tool("orch_batch", bad)).reply.isError, true);
  }
  assert.equal((await tool("orch_batch", { ops: [{ tool: "x", op: "y" }] })).structured.status, 1);
});

await test("orch_batch keeps an error visible and never continues past one", async () => {
  const { tool, requests, replies } = harness();
  const ops = [
    { tool: "orch_query", op: "check" },
    { tool: "orch_query", op: "probe" },
    { tool: "orch_step", op: "select" },
  ];
  replies.push(ok(1, "action: fix input\n"), ok(3, "hold"), ok(0, "c"));
  const failed = await tool("orch_batch", { ops, continue_on_hold: true });
  assert.deepEqual([failed.structured.status, failed.reply.isError, requests.length], [1, true, 1]);
  replies.length = 0;
  replies.push(ok(3, "hold"), ok(1, "action: fix input\n"), ok(0, "c"));
  const mixed = await tool("orch_batch", { ops, continue_on_hold: true });
  assert.deepEqual([mixed.structured.status, mixed.reply.isError, requests.length], [1, true, 3]);
});

await test("a truncated result can be read back whole through output pages", async () => {
  const { tool, replies } = harness();
  const full = "é".repeat(1500) + "\nTypeError: boom\n";
  replies.push(ok(0, full));
  const first = (await tool("orch_query", { op: "check" })).structured;
  const sha256 = String(first.stdout_sha256);
  let joined = String(first.stdout);
  let offset = Buffer.byteLength(joined);
  for (;;) {
    const page = (await tool("orch_query", { op: "output", sha256, offset })).structured;
    joined += String(page.stdout);
    if (page.next_offset === null) break;
    offset = Number(page.next_offset);
  }
  assert.equal(joined, full);
  const errors = (await tool("orch_query", { op: "output", sha256, view: "errors" })).structured;
  assert.equal(errors.stdout, "TypeError: boom");
  const missing = await tool("orch_query", { op: "output", sha256: "0".repeat(64) });
  assert.equal(missing.reply.isError, true);
  assert.ok(missing.text.startsWith("action: pass sha256 from a truncated result"));
});

await test("guides are served as resources and through orch_query op=guide", async () => {
  const { result, error, tool } = harness({ byteBudget: 1_048_576 });
  const listed = (await result("resources/list")).resources as Json[];
  assert.ok(listed.some((resource) => resource.uri === "orch://guides/escalation"));
  const guides = listed.filter((resource) => resource.mimeType === "text/markdown");
  const templates = (await result("resources/templates/list")).resourceTemplates as Json[];
  assert.deepEqual(templates[0], {
    uriTemplate: "orch://guides/{topic}",
    name: "guide",
    mimeType: "text/markdown",
  });
  const read = json(
    (
      (await result("resources/read", { uri: "orch://guides/escalation" })).contents as unknown[]
    )[0],
  );
  const viaTool = await tool("orch_query", { op: "guide", topic: "escalation" });
  assert.equal(viaTool.structured.stdout, read.text);
  assert.deepEqual(await error(rpc(2, "resources/read", { uri: "orch://guides/nope" })), {
    code: -32002,
    message: "action: pass topic as one of " + guides.map((resource) => resource.name).join(", "),
    data: { uri: "orch://guides/nope" },
  });
  const modern = {
    _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
    uri: "file:///etc/passwd",
  };
  assert.equal((await error(rpc(3, "resources/read", modern))).code, -32602);
});

await test("describe returns the typed schema through the dispatcher", async () => {
  const { tool, requests, replies } = harness();
  replies.push(
    ok(
      0,
      "usage: orch.py check [options]\n\noptions:\n  --available PAIRS  provider:model pairs\n",
    ),
  );
  const described = await tool("orch_query", { op: "describe", name: "check" });
  assert.deepEqual(json(requests[0]).params, { command: "check", argv: ["--help"] });
  assert.deepEqual(json(described.structured.output).options, [
    { flags: ["--available"], metavar: "PAIRS", description: "provider:model pairs" },
  ]);
  assert.equal(described.text, "describe check");
});

await test("local ops reject parameters they do not take", async () => {
  const { tool } = harness();
  const refused = await tool("orch_query", { op: "guide", topic: "review", repo: "." });
  assert.equal(refused.reply.isError, true);
  assert.ok(refused.text.startsWith("action: guide does not take repo"));
});

await test("AO_MCP=0 serves no tools and every call says how to use the CLI", async () => {
  const { result, tool, requests } = harness({ enabled: false });
  assert.deepEqual((await result("tools/list")).tools, []);
  const refused = await tool("orch_query", { op: "board" });
  assert.equal(refused.reply.isError, true);
  assert.ok(refused.text.startsWith("action: AO_MCP=0 disables this server"));
  assert.equal(requests.length, 0);
});

const listenMeta = { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } };

await test("listen URIs read as the structuredContent of their orch_query op", async () => {
  const { result, tool, requests, replies } = harness();
  const listed = (await result("resources/list")).resources as Json[];
  assert.ok(listed.some((resource) => resource.uri === "orch://fleet/exceptions"));
  const templates = (await result("resources/templates/list")).resourceTemplates as Json[];
  assert.deepEqual(
    templates.map((template) => template.uriTemplate),
    [
      "orch://guides/{topic}",
      "orch://plans/{repo}/{slug}",
      "orch://gates/{repo}/{ref}",
      "orch://leases/{repo}",
    ],
  );
  const cases: [string, Json][] = [
    ["orch://fleet/exceptions", { op: "board", exceptions: true }],
    [
      "orch://gates/agent-orchestration/%23624",
      { op: "history", ref: "#624", extra: ["--gates", "--repo=agent-orchestration"] },
    ],
  ];
  for (const [uri, args] of cases) {
    replies.push(ok(0, '{"ok":true}'), ok(0, '{"ok":true}'));
    const read = await result("resources/read", { uri, ...listenMeta });
    const content = json((read.contents as unknown[])[0]);
    assert.equal(content.uri, uri);
    assert.equal(content.mimeType, "application/json");
    const viaTool = await tool("orch_query", args);
    assert.equal(content.text, JSON.stringify(viaTool.structured));
    assert.deepEqual(requests.at(-2), requests.at(-1));
  }
});

await test("resources/read keeps the orch_query byte budget", async () => {
  const budget = 1024;
  const { result, tool, replies } = harness({ byteBudget: budget });
  const big = "x".repeat(4 * budget);
  replies.push(ok(0, big), ok(0, big));
  const read = await result("resources/read", { uri: "orch://fleet/exceptions", ...listenMeta });
  const text = String(json((read.contents as unknown[])[0]).text);
  const viaTool = await tool("orch_query", { op: "board", exceptions: true });
  assert.equal(text, JSON.stringify(viaTool.structured));
  const parsed = json(JSON.parse(text));
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.omitted_bytes, big.length - budget);
  assert.ok(String(parsed.stdout).length <= budget);
  assert.equal(typeof parsed.stdout_sha256, "string");
});

await test("a plan URI reads plan-check of <slug>.md next to assets.yaml", async () => {
  const { result, requests, replies } = harness();
  replies.push(ok(0, "plan: 1 lines"));
  const assets = process.env.AGENT_ORCHESTRATION_ASSETS;
  process.env.AGENT_ORCHESTRATION_ASSETS = "/state/agent-orchestration/assets.yaml";
  try {
    await result("resources/read", { uri: "orch://plans/o%2Fr/queue", ...listenMeta });
  } finally {
    if (assets === undefined) delete process.env.AGENT_ORCHESTRATION_ASSETS;
    else process.env.AGENT_ORCHESTRATION_ASSETS = assets;
  }
  assert.deepEqual(json(requests[0]).params, {
    command: "plan-check",
    argv: ["/state/agent-orchestration/plans/queue.md"],
  });
});

await test("unreadable listen URIs answer an error naming why, and AO_MCP=0 holds", async () => {
  const { error, requests } = harness();
  const refused: [string, string][] = [
    ["orch://leases/o%2Fr", "orch://leases/{repo} has no read-only operation"],
    ["orch://plans/o%2Fr/a%2Fb", "Unsupported URI; action: read orch://guides/{topic} or"],
    ["orch://plans/o%2Fr/..", "Unsupported URI; action: read orch://guides/{topic} or"],
    ["orch://gates/o%2F..%2Fr/ref", "Unsupported URI; action: read orch://guides/{topic} or"],
    ["orch://gates/%2F/ref", "Unsupported URI; action: read orch://guides/{topic} or"],
    ["orch://plans/o/a%00", "Unsupported URI"],
    ["orch://plans/o/", "Unsupported URI"],
    ["orch://plans/o/a/b", "Unsupported URI"],
  ];
  for (const [uri, start] of refused) {
    const fault = await error(rpc(2, "resources/read", { uri, ...listenMeta }));
    assert.equal(fault.code, -32602, uri);
    assert.ok(String(fault.message).startsWith(start), String(fault.message));
    assert.deepEqual(fault.data, { uri });
  }
  // Legacy stdio (no _meta envelope) answers the same -32602, not the guide-not-found -32002.
  for (const [uri] of refused) {
    const fault = await error(rpc(3, "resources/read", { uri }));
    assert.equal(fault.code, -32602, uri);
    assert.deepEqual(fault.data, { uri });
  }
  assert.equal(requests.length, 0);
  const off = harness({ enabled: false });
  const read = await off.result("resources/read", {
    uri: "orch://fleet/exceptions",
    ...listenMeta,
  });
  const content = json((read.contents as unknown[])[0]);
  assert.equal(json(JSON.parse(String(content.text))).status, 1);
  assert.ok(String(content.text).includes("AO_MCP=0 disables this server"));
  assert.equal(off.requests.length, 0);
});
