import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { stdinDisabled } from "./regular-file.ts";
import { executeRpc } from "./rpc-executor.ts";
import { withCallerProcessState } from "./rpc-process-state.ts";
import { readStdin } from "./stdin-handover.ts";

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
void test("a batch of an invalid caller goes to Python whole, or is refused when Python is blocked", () => {
  const keyed = snapshot("bad", "--idempotency-key=one");
  const bytes = Buffer.from(
    JSON.stringify([
      { ...snapshot("bad"), id: 1 },
      { ...keyed, id: 2 },
    ]),
  );
  const invalid = { ...caller, cwd: "relative" };
  assert.equal(executeRpc(bytes, invalid), undefined);
  const env = { ...caller.env, AO_ALLOW_PYTHON: "0" };
  const replies = JSON.parse(executeRpc(bytes, { ...invalid, env }) ?? "[]") as {
    id: number;
    error: { code: number };
  }[];
  assert.deepEqual(
    replies.map(({ id, error }) => [id, error.code]),
    [
      [1, -32000],
      [2, -32000],
    ],
  );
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
  const reads = t.mock.method(fs, "openSync");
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

const gateFrame = (argv: string[]) =>
  Buffer.from(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "mutate",
      params: { command: "dispatch-check", argv: [...argv, "--idempotency-key", "once"] },
    }),
  );
void test("caller scope restores all process state after an exception", (t) => {
  const cwd = process.cwd(),
    env = { ...process.env },
    mask = process.umask(0o027),
    code = process.exitCode;
  t.after(() => {
    process.umask(mask);
  });
  const context = { ...caller, env: { ...caller.env, TZ: "Pacific/Auckland", TMPDIR: root } };
  assert.throws(
    () =>
      executeRpc(gateFrame([]), context, () => {
        assert.equal(process.cwd(), root);
        assert.equal(process.env.TZ, context.env.TZ);
        assert.equal(tmpdir(), root);
        assert.equal(process.env.LC_CTYPE, env.LC_CTYPE);
        assert.equal(process.umask(caller.umask), caller.umask);
        process.exitCode = 9;
        throw new Error("gate threw");
      }),
    { message: "gate threw" },
  );
  assert.deepEqual(
    [process.cwd(), { ...process.env }, process.umask(mask), process.exitCode],
    [cwd, env, 0o027, code],
  );
});
void test("caller scope falls back to root after original cwd disappears", () => {
  const before = process.cwd(),
    dir = mkdtempSync(join(root, "gone-"));
  try {
    process.chdir(dir);
    executeRpc(gateFrame([]), caller, () => {
      rmSync(dir, { recursive: true });
      return false;
    });
    assert.equal(process.cwd(), "/");
  } finally {
    process.chdir(before);
  }
});
void test("caller scope rejects a failed chdir before permit", (t) => {
  t.mock.method(process, "chdir", () => {
    throw new Error("ENOENT");
  });
  const result = executeRpc(gateFrame([]), caller, () => assert.fail("gate ran"));
  assert.partialDeepStrictEqual(JSON.parse(result ?? "null") as unknown, {
    error: { code: -32602, message: "Invalid cwd" },
  });
});
void test("RPC observed stdin never probes fd zero or hands over frames", (t) => {
  const probe = t.mock.method(fs, "fstatSync", () => {
    throw new Error("unexpected probe");
  });
  syncBuiltinESMExports();
  try {
    executeRpc(gateFrame(["--observed", "-"]), caller, () => {
      assert.equal(readStdin(32), undefined);
      return false;
    });
    assert.equal(probe.mock.callCount(), 0);
    assert.equal(stdinDisabled(), false);
    readStdin(32);
    assert.equal(probe.mock.callCount(), 1);
    assert.throws(
      () =>
        executeRpc(gateFrame([]), caller, () => {
          throw new Error("probe");
        }),
      { message: "probe" },
    );
    assert.equal(stdinDisabled(), false);
    readStdin(32);
    assert.equal(probe.mock.callCount(), 2);
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});
void test("undefined caller TZ clears worker TZ", () => {
  const prior = process.env.TZ;
  try {
    process.env.TZ = "Pacific/Auckland";
    withCallerProcessState({ ...caller, env: { ...caller.env, TZ: undefined } }, () => {
      assert.equal(process.env.TZ, undefined);
      return undefined;
    });
    assert.equal(process.env.TZ, "Pacific/Auckland");
  } finally {
    if (prior === undefined) delete process.env.TZ;
    else process.env.TZ = prior;
  }
});
void test("a deleted initial worker cwd falls back to root", () => {
  const before = process.cwd(),
    dir = mkdtempSync(join(root, "gone-"));
  try {
    process.chdir(dir);
    rmSync(dir, { recursive: true });
    let ran = false;
    executeRpc(gateFrame([]), caller, () => {
      ran = true;
      assert.equal(process.cwd(), root);
      return false;
    });
    assert.ok(ran);
    assert.equal(process.cwd(), "/");
  } finally {
    process.chdir(before);
  }
});
