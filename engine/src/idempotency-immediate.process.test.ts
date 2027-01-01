import assert from "node:assert/strict";
import fs from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS, spawnSync } from "../tooling/process-timeout.fixture.ts";
import {
  assets,
  cwd,
  effects,
  env,
  flags,
  lock,
  log,
  receipt,
  root,
} from "../tooling/tests/rpc-key-fixture.ts";
import { cliEntry } from "./pipe/pipe-parity-fixture.fixture.ts";

const key = "retry:save";
function call(pipe: boolean, succeeds = false) {
  const args = pipe ? ["pipe", "batch", "--idempotency-key", "retry"] : ["--rpc"];
  const body = pipe ? { id: "save", operation: "log", args: { argv: flags } } : log(key);
  const result = spawnSync(process.execPath, [cliEntry, ...args], {
    cwd,
    env: { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
    input: JSON.stringify(body) + "\n",
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.ifError(result.error);
  assert.ok(result.stdout, result.stderr);
  const reply = JSON.parse(result.stdout) as {
    error?: { code: number };
    status?: string;
    stdout?: string;
    result?: { status: number };
  };
  if (succeeds) {
    assert.equal(effects(), 1, result.stdout);
    assert.equal(fs.existsSync(receipt(key)), true);
    if (pipe) assert.equal(reply.status, "completed", result.stdout);
    else assert.equal(reply.result?.status, 0, result.stdout);
    return result.stdout;
  }
  assert.equal(effects(), 0, result.stdout);
  assert.equal(fs.existsSync(receipt(key)), false);
  if (pipe) {
    assert.equal(reply.status, "failed", result.stdout);
    assert.equal(result.status, 1);
    assert.equal(
      reply.stdout,
      "action: restore access to the idempotency receipts directory and check the mutation state before retrying\n",
    );
  } else assert.equal(reply.error?.code, -32000, result.stdout);
  return result.stdout;
}

for (const pipe of [false, true]) {
  for (const closed of [false, true]) {
    const store = closed ? "unreadable expired sibling" : "directory at .sweep.lock";
    void test(
      (pipe ? "pipe" : "RPC") + " retries immediately after a failed sweep: " + store,
      () => {
        fs.writeFileSync(assets, "providers: {}\n");
        fs.mkdirSync(root);
        if (closed) {
          const sibling = receipt("other");
          fs.writeFileSync(
            sibling,
            JSON.stringify({
              fingerprint: "old",
              result: { status: 0, stdout: "old", stderr: "" },
            }),
          );
          fs.utimesSync(sibling, 1, 1);
          fs.chmodSync(sibling, 0);
        } else fs.mkdirSync(join(root, ".sweep.lock"));
        const initial = fs.readdirSync(root);
        call(pipe);
        const controls = closed ? [".sweep", ".sweep.lock", basename(lock("other"))] : [];
        const files = [...initial, ...controls];
        assert.deepEqual(fs.readdirSync(root).sort(), files.sort());
        // A failed read follows publication of the mark. Only this retry skips the sweep.
        const second = call(pipe, closed);
        if (closed) files.push(basename(lock(key)), basename(receipt(key)));
        assert.deepEqual(fs.readdirSync(root).sort(), files.sort());
        if (closed) {
          const saved = fs.readFileSync(receipt(key));
          assert.equal(call(pipe, true), second);
          assert.deepEqual(fs.readFileSync(receipt(key)), saved);
          assert.deepEqual(fs.readdirSync(root).sort(), files.sort());
        } else {
          fs.rmdirSync(join(root, ".sweep.lock"));
          call(pipe, true);
        }
      },
    );
  }
}
