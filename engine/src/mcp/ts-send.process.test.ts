import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { isolatedTs } from "../../tooling/tests/ts-transport.ts";

void test("MCP stdio answers a query and ignores a notification without Python", (t) => {
  const { dir } = isolatedTs(t);
  const input =
    [
      { jsonrpc: "2.0", method: "notifications/initialized" },
      {
        jsonrpc: "2.0",
        method: "tools/call",
        id: "orchard",
        params: { name: "orch_query", arguments: { op: "plan_check", plan: "missing.md" } },
      },
    ]
      .map((item) => JSON.stringify(item))
      .join("\n") + "\n";
  const child = spawnSync(process.execPath, [dir + "/engine/src/mcp/entry.ts"], {
    input: "{\n" + JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: [] }) + "\n" + input,
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim().split("\n").length, 3);
  assert.ok(child.stdout.includes('"id":"orchard"'));
  assert.ok(child.stdout.includes("missing.md"));
  assert.ok(child.stdout.includes('"code":-32700'));
  assert.ok(child.stdout.includes('"code":-32600'));
});
