import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import test, { mock } from "node:test";

import { record } from "../contracts.ts";
import { EventBus } from "../daemon-events.ts";
import { serveMcp } from "./http.ts";
import { openListen } from "./listen.ts";
import { readCall } from "./resources.ts";

const version = "2026-07-28";
const meta = { _meta: { "io.modelcontextprotocol/protocolVersion": version } };
const idKey = "io.modelcontextprotocol/subscriptionId";
const headers = { "mcp-method": "subscriptions/listen", "mcp-protocol-version": version };
const send = (): Promise<unknown> => Promise.resolve({});
const plan = "orch://plans/a/p";
const leases = "orch://leases/b";
const fleet = "orch://fleet/exceptions";
type Message = Record<string, unknown>;

// Records what the listen stream writes; `full` makes every write report backpressure.
class Sink {
  readonly chunks: string[] = [];
  readonly handlers = new Map<string, (() => void)[]>();
  readonly socket = null;
  status = 0;
  head: Record<string, string> = {};
  writableEnded = false;
  destroyed = false;
  full = false;
  writeHead(status: number, head: Record<string, string>) {
    this.status = status;
    this.head = head;
    return this;
  }
  write(chunk: string) {
    this.chunks.push(chunk);
    return !this.full;
  }
  end(chunk: string) {
    this.chunks.push(chunk);
    this.writableEnded = true;
    return this;
  }
  on(name: string, handler: () => void) {
    this.handlers.set(name, [...(this.handlers.get(name) ?? []), handler]);
    return this;
  }
  once(name: string, handler: () => void) {
    return this.on(name, handler);
  }
  emit(name: string) {
    for (const handler of this.handlers.get(name) ?? []) handler();
  }
  destroy() {
    this.destroyed = true;
    this.emit("close");
    return this;
  }
  messages(): Message[] {
    const frames = this.chunks.join("").split("\n\n");
    return frames
      .filter((f) => f.startsWith("data: "))
      .map((f) => JSON.parse(f.slice(6)) as Message);
  }
  updates(): Message[] {
    return this.messages().filter((m) => m.method === "notifications/resources/updated");
  }
  uris(): unknown[] {
    return this.updates().map((m) => (record(m.params) ? m.params.uri : undefined));
  }
}

function body(uris: unknown, id: unknown = 1): string {
  const notifications = { resourceSubscriptions: uris };
  const params = { ...meta, notifications };
  return JSON.stringify({ jsonrpc: "2.0", id, method: "subscriptions/listen", params });
}

async function listen(
  bus: EventBus,
  uris: unknown,
  env: NodeJS.ProcessEnv = {},
  extra: Record<string, string> = {},
) {
  const sink = new Sink();
  const full = { AO_MCP_OUTPUT_DIR: "/tmp/ao-listen-test", ...env };
  const res = sink as unknown as ServerResponse;
  const reply = await serveMcp({ ...headers, ...extra }, body(uris), send, full, "9.9.9", (m) =>
    openListen(res, m, bus, full),
  );
  return { sink, reply };
}

function code(reply: { body: string } | undefined): unknown {
  const parsed: unknown = JSON.parse(reply?.body ?? "{}");
  return record(parsed) && record(parsed.error) ? parsed.error.code : undefined;
}

const turn = () => new Promise((resolve) => setImmediate(resolve));

await test("invalidations follow the URI repo and the fleet view gets every event", async () => {
  const bus = new EventBus(16);
  const { sink, reply } = await listen(bus, [plan, leases, fleet]);
  assert.equal(reply, undefined);
  assert.equal(sink.status, 200);
  assert.equal(sink.head["Content-Type"], "text/event-stream");
  assert.equal(sink.head["X-Accel-Buffering"], "no");
  assert.deepEqual(sink.messages(), [
    {
      jsonrpc: "2.0",
      method: "notifications/subscriptions/acknowledged",
      params: {
        _meta: { [idKey]: 1 },
        notifications: { resourceSubscriptions: [plan, leases, fleet] },
      },
    },
  ]);
  bus.publish({ repo: "a", kind: "item" });
  await turn();
  assert.deepEqual(sink.uris(), [plan, fleet]);
  assert.deepEqual(sink.updates()[0], {
    jsonrpc: "2.0",
    method: "notifications/resources/updated",
    params: { _meta: { [idKey]: 1, "orch/seq": 1 }, uri: plan },
  });
  bus.publish({ repo: "c", kind: "item" });
  await turn();
  assert.deepEqual(sink.uris().slice(2), [fleet]);
  bus.publish({ repo: null, kind: "mutate" });
  await turn();
  assert.deepEqual(sink.uris().slice(3), [plan, leases, fleet]);
});

await test("percent-encoded repos match and gate refs only scope by repo", async () => {
  const bus = new EventBus(16);
  const gate = "orch://gates/o%2Fr/refs%2Fheads%2Fmain";
  const { sink } = await listen(bus, [gate, "orch://plans/o%2Fr/slug", "orch://leases/o"]);
  bus.publish({ repo: "o/r", kind: "review-round", ref: "other" });
  await turn();
  assert.deepEqual(sink.uris(), [gate, "orch://plans/o%2Fr/slug"]);
});

await test("a burst collapses into one invalidation per URI with the latest seq", async () => {
  const bus = new EventBus(8);
  const { sink } = await listen(bus, [plan, leases, fleet]);
  for (let i = 0; i < 50; i++) bus.publish({ repo: "a", kind: "log" });
  await turn();
  await turn();
  assert.deepEqual(
    sink.updates().map((m) => m.params),
    [
      { _meta: { [idKey]: 1, "orch/seq": 50 }, uri: plan },
      { _meta: { [idKey]: 1, "orch/seq": 50 }, uri: fleet },
    ],
  );
});

await test("a stalled consumer only accumulates one pending entry per URI", async () => {
  const bus = new EventBus(8);
  const sink = new Sink();
  sink.full = true;
  const request = JSON.parse(body([plan, fleet], 7)) as Message;
  assert.equal(openListen(sink as unknown as ServerResponse, request, bus, {}), undefined);
  for (let i = 0; i < 1000; i++) bus.publish({ repo: "a", kind: "log" });
  await turn();
  assert.equal(sink.chunks.length, 1);
  sink.full = false;
  sink.emit("drain");
  assert.equal(sink.chunks.length, 2);
  assert.deepEqual(
    sink.updates().map((m) => m.params),
    [
      { _meta: { [idKey]: 7, "orch/seq": 1000 }, uri: plan },
      { _meta: { [idKey]: 7, "orch/seq": 1000 }, uri: fleet },
    ],
  );
});

await test("unsupported URIs and more than 64 URIs are refused before streaming", async () => {
  const bus = new EventBus(8);
  for (const uris of [
    ["file:///x"],
    ["orch://plans/a"],
    ["orch://leases/a/b"],
    ["orch://leases/a?x=1"],
    ["orch://leases/%E0%A4%A"],
    ["orch://plans//slug"],
    ["orch://guides/review"],
    ["orch://constructor/a"],
    ["orch://leases/team repo"],
    ["orch://leases/o/r"],
    ["orch://plans/a/p%2"],
    ["orch://plans/a/p%zz"],
    ["orch://leases/a@b"],
    ["orch://leases/%FF"],
    [1],
    null,
    { 0: "orch://leases/a" },
    "orch://leases/a",
    Array.from({ length: 65 }, (_, i) => `orch://leases/r${i}`),
  ]) {
    const { sink, reply } = await listen(bus, uris);
    assert.equal(reply?.status, 400, JSON.stringify(uris));
    assert.equal(code(reply), -32602);
    assert.equal(sink.chunks.length, 0);
  }
  assert.equal(bus.listenerCount, 0);
  const most = Array.from({ length: 64 }, (_, i) => `orch://leases/r${i}`);
  assert.equal((await listen(bus, most)).reply, undefined);
  assert.equal(bus.listenerCount, 1);
});

await test("the listener cap answers 429 and invalid settings name their variable", async () => {
  const bus = new EventBus(8);
  const env = { AO_MCP_MAX_LISTENERS: "1" };
  assert.equal((await listen(bus, [fleet], env)).reply, undefined);
  const refused = (await listen(bus, [fleet], env)).reply;
  assert.equal(refused?.status, 429);
  assert.equal(code(refused), -32000);
  for (const [name, value] of [
    ["AO_MCP_MAX_LISTENERS", "0"],
    ["AO_MCP_LISTEN_IDLE_SECONDS", "86401"],
    ["AO_MCP_LISTEN_IDLE_SECONDS", "soon"],
  ] as const) {
    const { reply } = await listen(new EventBus(8), [fleet], { [name]: value });
    assert.equal(reply?.status, 500);
    assert.ok(reply.body.includes(name));
  }
});

await test("a silent stream closes gracefully after the idle limit", async (t) => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.after(() => mock.timers.reset());
  const bus = new EventBus(8);
  const { sink } = await listen(bus, [fleet], { AO_MCP_LISTEN_IDLE_SECONDS: "20" });
  mock.timers.tick(15_000);
  assert.equal(sink.chunks.at(-1), ":\n\n");
  bus.publish({ repo: "a", kind: "log" });
  await turn();
  mock.timers.tick(19_999);
  assert.equal(sink.writableEnded, false);
  mock.timers.tick(1);
  assert.equal(sink.writableEnded, true);
  assert.deepEqual(sink.messages().at(-1), {
    jsonrpc: "2.0",
    id: 1,
    result: { resultType: "complete", _meta: { [idKey]: 1 } },
  });
  assert.equal(bus.listenerCount, 0);
});

await test("closing the bus ends every stream gracefully", async () => {
  const bus = new EventBus(8);
  const first = await listen(bus, [fleet]);
  const second = await listen(bus, [plan]);
  bus.close();
  for (const { sink } of [first, second]) {
    assert.equal(sink.writableEnded, true);
    assert.equal(sink.messages().at(-1)?.id, 1);
  }
  assert.equal(bus.listenerCount, 0);
});

await test("a client disconnect frees the stream", async () => {
  const bus = new EventBus(8);
  const { sink } = await listen(bus, [plan, fleet]);
  assert.equal(bus.listenerCount, 1);
  sink.emit("close");
  assert.equal(bus.listenerCount, 0);
  assert.equal(bus.waiterCount, 0);
  bus.publish({ repo: "a", kind: "log" });
  await turn();
  assert.equal(sink.chunks.length, 1);
});

await test("a disconnect before the scheduled flush writes nothing and re-arms no timer", async (t) => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.after(() => mock.timers.reset());
  const bus = new EventBus(8);
  const { sink } = await listen(bus, [fleet], { AO_MCP_LISTEN_IDLE_SECONDS: "20" });
  bus.publish({ repo: "a", kind: "log" });
  sink.destroy();
  await turn();
  assert.equal(sink.chunks.length, 1);
  mock.timers.tick(20_000);
  assert.equal(sink.writableEnded, false);
  assert.equal(bus.listenerCount, 0);
});

await test("listen keeps the header checks and needs a request id", async () => {
  const bus = new EventBus(8);
  const wrong = await listen(bus, [fleet], {}, { "mcp-protocol-version": "2025-11-25" });
  assert.equal(wrong.reply?.status, 400);
  assert.equal(code(wrong.reply), -32020);
  const method = await listen(bus, [fleet], {}, { "mcp-method": "tools/list" });
  assert.equal(method.reply?.status, 400);
  assert.equal(bus.listenerCount, 0);
  const request = JSON.parse(body([fleet], null)) as Message;
  assert.equal(openListen(new Sink() as unknown as ServerResponse, request, bus, {})?.status, 400);
  const long = JSON.parse(body([fleet], "x".repeat(129))) as Message;
  assert.equal(openListen(new Sink() as unknown as ServerResponse, long, bus, {})?.status, 400);
  assert.equal(bus.listenerCount, 0);
  const sink = new Sink();
  const old = { ...request, id: 2, params: { notifications: {}, _meta: {} } };
  assert.equal(openListen(sink as unknown as ServerResponse, old, bus, {})?.status, 400);
});

await test("a listen without resource URIs acknowledges an empty filter", async () => {
  const bus = new EventBus(8);
  const { sink } = await listen(bus, []);
  const ack = sink.messages()[0];
  assert.ok(record(ack) && record(ack.params));
  assert.deepEqual(ack.params.notifications, {});
});

await test("a response that closed before listen opened registers nothing", () => {
  const bus = new EventBus(8);
  const sink = new Sink();
  sink.destroyed = true;
  const request = JSON.parse(body([fleet])) as Message;
  assert.equal(openListen(sink as unknown as ServerResponse, request, bus, {}), undefined);
  assert.equal(bus.listenerCount, 0);
  assert.equal(sink.chunks.length, 0);
});

await test("a graceful close destroys a response that never drains", async (t) => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.after(() => mock.timers.reset());
  const bus = new EventBus(8);
  const stalled = await listen(bus, [fleet]);
  const drained = await listen(bus, [fleet]);
  bus.close();
  drained.sink.emit("finish");
  mock.timers.tick(4999);
  assert.equal(stalled.sink.destroyed, false);
  mock.timers.tick(1);
  assert.equal(stalled.sink.destroyed, true);
  assert.equal(drained.sink.destroyed, false);
});

await test("a listen without jsonrpc 2.0 is an invalid request", async () => {
  const bus = new EventBus(8);
  const request = JSON.parse(body([fleet])) as Message;
  delete request.jsonrpc;
  const res = new Sink() as unknown as ServerResponse;
  const reply = await serveMcp(headers, JSON.stringify(request), send, {}, "9.9.9", (m) =>
    openListen(res, m, bus, {}),
  );
  assert.equal(reply?.status, 400);
  assert.equal(code(reply), -32600);
  assert.equal(bus.listenerCount, 0);
});

await test("listen and resources/read accept exactly the same URIs", async () => {
  const table: [string, boolean][] = [
    ["orch://fleet/exceptions", true],
    ["orch://plans/demo/queue", true],
    ["orch://plans/o%2Fr/queue", true],
    ["orch://gates/o%2Fr/main", true],
    ["orch://gates/o%2Fr/refs%2Fheads%2Fmain", true],
    ["orch://leases/demo", true],
    ["orch://plans/demo/.", false],
    ["orch://plans/demo/..", false],
    ["orch://plans/demo/a%2Fb", false],
    ["orch://gates/o/%2E%2E", false],
    ["orch://gates/o%2F..%2Fr/main", false],
    ["orch://leases/o%2F", false],
    ["orch://leases/.", false],
    ["orch://plans/demo/a%00", false],
  ];
  for (const [uri, accepted] of table) {
    const bus = new EventBus(8);
    const listened = (await listen(bus, [uri])).reply === undefined;
    const call = readCall(uri);
    const read =
      call !== undefined && !("refusal" in call && call.refusal.startsWith("Unsupported"));
    assert.equal(listened, accepted, `listen ${uri}`);
    assert.equal(read, accepted, `read ${uri}`);
  }
});
