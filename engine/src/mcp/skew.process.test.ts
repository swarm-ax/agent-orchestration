import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { record } from "../contracts.ts";
import { freshHandler } from "./skew.ts";

function script(body: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "mcp-skew-")), "child.mjs");
  writeFileSync(path, body);
  return path;
}

const line = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" });

await test("the fresh server answers the forwarded line", async () => {
  const child = script(
    'process.stdin.setEncoding("utf8").on("data", (c) => process.stdout.write(`{"echo":${JSON.stringify(c.trim())}}\\n`));',
  );
  const reply = await freshHandler(5000, [child])(line);
  assert.deepEqual(JSON.parse(reply ?? ""), { echo: line });
});

await test("a hung or dead fresh server answers the request with an action error", async () => {
  for (const body of ["setInterval(() => undefined, 1000);", "process.exit(0);"]) {
    const reply = await freshHandler(300, [script(body)])(line);
    const parsed: unknown = JSON.parse(reply ?? "");
    assert.ok(record(parsed) && record(parsed.error));
    assert.equal(parsed.id, 7);
    assert.ok(String(parsed.error.message).startsWith("action: "));
  }
});

await test("a notification sent to a dead fresh server yields no reply", async () => {
  const note = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(await freshHandler(300, [script("process.exit(0);")])(note), undefined);
});
