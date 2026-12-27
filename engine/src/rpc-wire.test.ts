import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import process from "node:process";
import test from "node:test";

import * as dispatcher from "./dispatcher.ts";
import { emitReply, engineDir, lossy, lossyEnvironment } from "./rpc-wire.ts";

await test("dispatcher preserves its wire exports", () => {
  assert.equal(dispatcher.emitReply, emitReply);
  assert.equal(dispatcher.engineDir, engineDir);
  assert.equal(dispatcher.lossy, lossy);
  assert.equal(dispatcher.lossyEnvironment, lossyEnvironment);
});

await test("engineDir resolves a launcher directory even without its bridge", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rpc-wire-"));
  const saved = process.env.AO_ENGINE_DIR;
  t.after(() => {
    if (saved === undefined) delete process.env.AO_ENGINE_DIR;
    else process.env.AO_ENGINE_DIR = saved;
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(existsSync(join(dir, "bridge.py")), false);
  const source = dirname(dispatcher.bridge);
  process.env.AO_ENGINE_DIR = `${dir}/missing/..//`;
  assert.equal(engineDir(true), dir);
  assert.equal(engineDir(), source);
  assert.equal(engineDir(false), source);
  process.env.AO_ENGINE_DIR = parse(dir).root;
  assert.equal(engineDir(true), parse(dir).root);
  process.env.AO_ENGINE_DIR = "relative";
  assert.equal(engineDir(true), source);
  delete process.env.AO_ENGINE_DIR;
  assert.equal(engineDir(true), source);
});

await test("loss checks preserve Unicode and reject replacement characters and lone surrogates", (t) => {
  assert.equal(lossy("á 🐝"), false);
  for (const value of ["\uFFFD", "\uD800", "\uDC00"]) assert.equal(lossy(value), true);

  const key = "AO_WIRE_\uFFFD";
  t.after(() => {
    delete process.env.AO_WIRE_TEST;
    delete process.env[key];
  });
  process.env.AO_WIRE_TEST = "á";
  assert.equal(lossyEnvironment(), false);
  process.env.AO_WIRE_TEST = "\uFFFD";
  assert.equal(lossyEnvironment(), true);
  delete process.env.AO_WIRE_TEST;
  process.env[key] = "a";
  assert.equal(lossyEnvironment(), true);
});

await test("emitReply preserves bytes or reports a JSON-RPC error with the recovered ID", (t) => {
  const saved = process.exitCode;
  const output: unknown[] = [];
  t.after(() => {
    process.exitCode = saved;
  });
  t.mock.method(process.stdout, "write", (chunk: unknown) => {
    output.push(chunk);
    return true;
  });
  const rpc = '{"jsonrpc":"2.0","id":1,"error":{"code":-32600,"message":"bad request"}}';
  const daemon = '{"jsonrpc":"2.0","id":2,"result":{"pid":10,"engine_version":"1.2.3"}}';
  for (const [raw, allowDaemon] of [
    [` ${rpc}\n`, false],
    [`[${rpc}]\n`, false],
    [daemon, true],
  ] as const) {
    emitReply(raw, allowDaemon);
    assert.equal(output.pop(), raw);
    assert.equal(process.exitCode, saved);
  }
  emitReply("");
  assert.deepEqual(output, []);
  for (const [raw, id] of [
    [daemon, 2],
    [`[${daemon}]`, null],
    ["[]", null],
    ['{"id":"retry"}', "retry"],
    ['{"id":1.5}', 1.5],
    ['{"id":-9007199254740991}', -Number.MAX_SAFE_INTEGER],
    ['{"id":9007199254740992}', null],
    ['{"id":1e309}', null],
    ['{"id":false}', null],
    ["{", null],
  ] as const) {
    emitReply(raw);
    assert.equal(
      output.pop(),
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message:
            "Invalid dispatcher reply. The command may have run. Check history before retrying.",
        },
      }) + "\n",
    );
    assert.equal(process.exitCode, 1);
  }
});
