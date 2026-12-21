import assert from "node:assert/strict";
import test from "node:test";

import { guardSkew } from "./skew.ts";

const listChanged = JSON.stringify({
  jsonrpc: "2.0",
  method: "notifications/tools/list_changed",
});

const initialize = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
const list = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" });
const ping = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" });

function rig() {
  const state = { installed: "1.0.0", served: 0, fresh: 0 };
  const handle = guardSkew(
    () => {
      state.served += 1;
      return Promise.resolve("old");
    },
    () => state.installed,
    "1.0.0",
    () => {
      state.fresh += 1;
      return Promise.resolve("new");
    },
  );
  return { state, handle };
}

await test("an unchanged skill is served in process", async () => {
  const { state, handle } = rig();
  assert.equal(await handle(list), "old");
  assert.deepEqual([state.served, state.fresh], [1, 0]);
});

await test("an updated skill is served by a fresh server and a legacy client hears list_changed once", async () => {
  const { state, handle } = rig();
  await handle(initialize);
  state.installed = "1.1.0";
  assert.equal(await handle(list), `${listChanged}\nnew`);
  assert.equal(await handle(list), "new");
  assert.equal(state.served, 1);
  assert.equal(state.fresh, 2);
});

await test("a stateless client gets no unsolicited notification", async () => {
  const { state, handle } = rig();
  state.installed = "1.1.0";
  assert.equal(await handle(list), "new");
  assert.equal(await handle(ping), "new");
});
