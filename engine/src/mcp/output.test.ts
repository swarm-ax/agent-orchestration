import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { chmodSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runLocal } from "./local.ts";
import { ToolInputError } from "./ops.ts";
import { bounded, readOutput } from "./output.ts";

const scratch = () => join(mkdtempSync(join(tmpdir(), "mcp-out-")), "store");

await test("output within the budget is returned whole and nothing is stored", () => {
  const directory = scratch();
  assert.deepEqual(bounded(directory, "short", 100), { text: "short", omitted: 0 });
  assert.throws(() => readdirSync(directory));
});

await test("an oversized stream is cut at a character boundary and stored privately", () => {
  const directory = scratch();
  const full = "é".repeat(100);
  const result = bounded(directory, full, 51);
  assert.equal(Buffer.byteLength(result.text), 50);
  assert.equal(result.omitted, 150);
  assert.equal(String(result.sha256).length, 64);
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  const [file] = readdirSync(directory);
  assert.equal(file, result.sha256);
  assert.equal(statSync(join(directory, String(file))).mode & 0o777, 0o600);
});

await test("pages reassemble the original bytes and carry a next offset", () => {
  const directory = scratch();
  const full = "naïve 🚀 text\n".repeat(40);
  const { sha256 } = bounded(directory, full, 10);
  assert.ok(sha256 !== undefined);
  let offset = 0;
  let joined = "";
  for (let pages = 0; pages < 200; pages += 1) {
    const page = readOutput(directory, sha256, "text", offset, 64);
    joined += String(page.stdout);
    assert.equal(page.total_bytes, Buffer.byteLength(full));
    if (page.next_offset === null) break;
    offset = Number(page.next_offset);
  }
  assert.equal(joined, full);
});

await test("errors and summary views reuse the distiller", () => {
  const directory = scratch();
  const full = [
    "ok line",
    "TypeError: boom",
    "more output",
    ...Array.from({ length: 200 }, (_, index) => `row ${index}`),
  ].join("\n");
  const { sha256 } = bounded(directory, full, 10);
  assert.ok(sha256 !== undefined);
  assert.equal(readOutput(directory, sha256, "errors", 0, 1024).stdout, "TypeError: boom");
  const summary = readOutput(directory, sha256, "summary", 0, 200);
  assert.ok(Buffer.byteLength(String(summary.stdout)) <= 200);
  assert.equal(summary.sha256, sha256);
});

await test("tampering, bad pointers, bad views and offsets are refused", () => {
  const directory = scratch();
  const { sha256 } = bounded(directory, "x".repeat(500), 10);
  assert.ok(sha256 !== undefined);
  const action = (error: unknown) =>
    error instanceof ToolInputError && error.message.startsWith("action: ");
  assert.throws(() => readOutput(directory, "0".repeat(64), "text", 0, 64), action);
  assert.throws(() => readOutput(directory, "../etc/passwd", "text", 0, 64), action);
  assert.throws(() => readOutput(directory, sha256, "html", 0, 64), action);
  for (const offset of [501, -100, 1.5, Number.NaN])
    assert.throws(() => readOutput(directory, sha256, "text", offset, 64), action);
  const stored = join(directory, sha256);
  chmodSync(stored, 0o600);
  writeFileSync(stored, "y".repeat(500));
  assert.throws(() => readOutput(directory, sha256, "text", 0, 64), action);
  chmodSync(directory, 0o755);
  assert.throws(() => readOutput(directory, sha256, "text", 0, 64), action);
});

await test("wrong-typed optional arguments are refused, not defaulted", async () => {
  const directory = scratch();
  const { sha256 } = bounded(directory, "x".repeat(500), 10);
  assert.ok(sha256 !== undefined);
  const deps = {
    send: () => Promise.reject(new Error("unused")),
    byteBudget: 64,
    outputDir: directory,
  };
  for (const args of [
    { sha256, offset: "10" },
    { sha256, view: 123 },
  ])
    await assert.rejects(runLocal("output", args, deps), ToolInputError);
  await assert.rejects(runLocal("guide", { topic: "review", name: 123 }, deps), ToolInputError);
});
