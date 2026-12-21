import assert from "node:assert/strict";
import test from "node:test";

import { daemonSend, type DaemonLink } from "./daemon.ts";

const query = { jsonrpc: "2.0", id: 1, method: "query", params: { command: "history", argv: [] } };
const keyed = {
  jsonrpc: "2.0",
  id: 2,
  method: "mutate",
  params: { command: "item", argv: ["--idempotency-key=k"] },
};
const unkeyed = { jsonrpc: "2.0", id: 3, method: "mutate", params: { command: "log", argv: [] } };

function rig(options: { enabled?: boolean; reply?: string | undefined; broken?: boolean } = {}) {
  const seen: { remote: string[]; fallback: unknown[] } = { remote: [], fallback: [] };
  const link = (): Promise<DaemonLink> => {
    if (options.broken === true) return Promise.reject(new Error("no daemon module"));
    return Promise.resolve({
      enabled: () => Promise.resolve(options.enabled ?? true),
      keyed: (request) => JSON.stringify(request).includes("--idempotency-key"),
      remote: (raw) => {
        seen.remote.push(raw);
        return Promise.resolve("reply" in options ? options.reply : '{"result":{"via":"daemon"}}');
      },
    });
  };
  const send = daemonSend((request) => {
    seen.fallback.push(request);
    return Promise.resolve({ result: { via: "python" } });
  }, link);
  return { send, seen };
}

await test("queries and keyed mutations go through the daemon", async () => {
  const { send, seen } = rig();
  assert.deepEqual(await send(query), { result: { via: "daemon" } });
  assert.deepEqual(await send(keyed), { result: { via: "daemon" } });
  assert.equal(seen.remote.length, 2);
  assert.equal(seen.fallback.length, 0);
});

await test("unkeyed mutations stay on the direct path", async () => {
  const { send, seen } = rig();
  assert.deepEqual(await send(unkeyed), { result: { via: "python" } });
  assert.equal(seen.remote.length, 0);
});

await test("a disabled, missing, silent or damaged daemon falls back to the direct path", async () => {
  for (const options of [
    { enabled: false },
    { broken: true },
    { reply: undefined },
    { reply: "not json" },
    { reply: "[1]" },
  ]) {
    const { send, seen } = rig(options);
    assert.deepEqual(await send(query), { result: { via: "python" } });
    assert.equal(seen.fallback.length, 1);
  }
});
