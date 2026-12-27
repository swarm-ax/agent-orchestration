import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { after, test } from "node:test";

import { executeRpc } from "./rpc-executor.ts";

const root = mkdtempSync(join(tmpdir(), "executor-"));
after(() => rmSync(root, { recursive: true, force: true }));
const caller = {
  cwd: root,
  env: { HOME: root, LANG: "C.UTF-8", PATH: process.env.PATH ?? "" },
  umask: 0o077,
};
const run = (request: unknown) => executeRpc(Buffer.from(JSON.stringify(request)), caller);
const snapshot = (out: string, ...extra: string[]) => ({
  jsonrpc: "2.0",
  method: "mutate",
  params: { command: "snapshot", argv: ["--from", "t3", "page.json", "--out", out, ...extra] },
});
writeFileSync(join(root, "page.json"), '{"threads":[],"next":null}');

void test("the checked-in RPC examples include invalid notifications and empty batches", () => {
  const contract = JSON.parse(
    readFileSync(new URL("../contracts/wire-v1.json", import.meta.url), "utf8"),
  ) as { rpc: { encoder_only?: boolean; request: unknown; response: unknown }[] };
  for (const row of contract.rpc) {
    if (row.encoder_only === true) continue;
    assert.equal(run(row.request), row.response === null ? "" : JSON.stringify(row.response));
  }
});
void test("preflight rejects the entire document before a keyed mutation, even after a notification", () => {
  const plain = snapshot("never");
  const keyed = snapshot("also-never", "--idempotency-key", "one");
  for (const request of [
    keyed,
    [plain, keyed],
    [plain, snapshot("third", "--idempotency-key=one")],
  ]) {
    assert.equal(run(request), undefined);
  }
  for (const path of ["never", "also-never", "third", ".config"])
    assert.equal(existsSync(join(root, path)), false);
});
void test("a mixed batch defers before a mutating notification even when a later handler would defer", () => {
  const before = process.cwd();

  const answer = run([
    snapshot("saved"),
    {
      jsonrpc: "2.0",
      method: "mutate",
      id: 2,
      params: { command: "check", argv: ["--available", "x:y"] },
    },
  ]);
  assert.equal(answer, undefined);
  assert.equal(existsSync(join(root, "saved")), false);
  assert.equal(run(snapshot("saved")), "");
  assert.equal(existsSync(join(root, "saved")), true);
  assert.equal(process.cwd(), before);
});
void test("invalid callers fail before touching state and parsing takes precedence", () => {
  for (const context of [
    { cwd: "" },
    { cwd: join(root, "page.json") },
    { cwd: 123 },
    { env: {} },
    { ...caller, umask: -1 },
  ]) {
    const bytes = Buffer.from(JSON.stringify({ ...snapshot("bad"), id: "i" }));
    assert.equal(
      executeRpc(bytes, context),
      '{"jsonrpc":"2.0","id":"i","error":{"code":-32602,"message":"Invalid cwd"}}',
    );
    assert.equal(
      executeRpc(Buffer.from([255]), context),
      '{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}',
    );
  }
  assert.equal(existsSync(join(root, "bad")), false);
});
void test("board JSON, unrecognized options and abbreviated keys defer before effects", () => {
  for (const [command, argv] of [
    ["board", ["--json"]],
    ["log", ["--unsupported"]],
    ["snapshot", ["--from", "t3", "page.json", "--out", "unknown", "--idem=x"]],
  ] as const) {
    assert.equal(
      run({ jsonrpc: "2.0", id: 1, method: "query", params: { command, argv } }),
      undefined,
    );
  }
  assert.equal(existsSync(join(root, "unknown")), false);
});

void test("keyed surface batches defer before severity reads assets in either order", (t) => {
  const query = { jsonrpc: "2.0", method: "query" };
  const keyed = { ...query, params: { command: "surface", argv: ["--idempotency-key=review"] } };
  const severity = { ...query, params: { command: "severity" } };
  const reads = t.mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  try {
    assert.equal(run({ ...severity, id: 1 })?.includes('"result"'), true);
    assert.ok(reads.mock.callCount() > 0);
    reads.mock.resetCalls();
    for (const first of [{ ...keyed, id: 1 }, keyed]) {
      for (const second of [{ ...severity, id: 2 }, severity]) {
        assert.equal(run([first, second]), undefined);
        assert.equal(run([second, first]), undefined);
      }
    }
    assert.equal(reads.mock.callCount(), 0);
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
});
