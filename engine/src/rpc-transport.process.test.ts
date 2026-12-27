import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, symlinkSync, unlinkSync, statSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { client } from "../tooling/daemon-fixture.ts";
import {
  effects,
  key,
  env,
  home,
  log,
  options,
  request,
  result,
  root,
  state,
} from "../tooling/tests/rpc-key-fixture.ts";
import { isolatedTs } from "../tooling/tests/ts-transport.ts";
const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
function rpc(value: unknown, backend?: string, noPython = false) {
  return spawnSync(process.execPath, [cli, "--rpc"], {
    ...options,
    env: { ...env, AO_ENGINE: backend, AO_NO_DAEMON: "1", PATH: noPython ? home : env.PATH },
    encoding: "utf8",
    input: JSON.stringify(value),
  });
}

for (const first of [true, false]) {
  void test("shared keyed receipts through direct RPC, TS first=" + String(first), () => {
    symlinkSync("/usr/bin/git", home + "/git");
    const plan = state + "/plans/harvest.md";
    unlinkSync(plan + ".dispatch.json");
    for (const call of [
      request("item", ["harvest", "item-7", "--state", "in progress", "--note", "otoño"], "i"),
      log(),
    ]) {
      const a = rpc(call, first ? "ts" : undefined, first);
      assert.equal(a.status, 0, call.params.command + a.stderr);
      result(a.stdout);
      const inode = statSync(plan).ino;
      const b = rpc(call, first ? "python" : "ts", !first);
      assert.equal(b.status, 0, b.stderr);
      assert.equal(a.stdout, b.stdout);
      assert.equal(statSync(plan).ino, inode);
    }
    assert.equal(effects(), 1);
  });
}

void test("a mixed batch defers as a unit and runs once only with Python", () => {
  const batch = [
    log(),
    { jsonrpc: "2.0", method: "query", id: 2, params: { command: "scope", argv: ["--help"] } },
  ];
  const absent = rpc(batch, "ts", true);
  assert.equal(absent.status, 1);
  assert.equal(absent.stdout, "");
  assert.equal(existsSync(root), false);
  assert.equal(effects(), 0);
  const fallback = rpc(batch, "ts");
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.equal(fallback.stdout, rpc(batch, "python").stdout);
  assert.equal(effects(), 1);
});

void test("MCP creates a keyed friction entry, pipe and Python replay the same effect", async (t) => {
  const { dir } = isolatedTs(t);
  const ts = { ...env, PATH: home, AO_ENGINE: "ts", AO_NO_DAEMON: "1" };
  const input =
    JSON.stringify({
      jsonrpc: "2.0",
      method: "tools/call",
      id: 19,
      params: {
        name: "orch_mutate",
        arguments: {
          op: "log",
          event: "friction",
          ref: "item-7",
          repo: "orchard",
          note: "one line",
          idempotency_key: key,
        },
      },
    }) + "\n";
  const child = spawnSync(process.execPath, [dir + "/engine/src/mcp/entry.ts"], {
    ...options,
    env: ts,
    input,
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(effects(), 1, child.stdout);
  const { executePipe } = (await import(
    dir + "/engine/src/pipe/executor.ts"
  )) as typeof import("./pipe/executor.ts");
  const original = process.cwd();
  process.chdir(options.cwd);
  try {
    const step = executePipe(
      { steps: [{ id: "one", operation: "log", args: { argv: log().params.argv } }] },
      { env: ts },
    );
    assert.equal(step.exitCode, 0, JSON.stringify(step));
    const output = result(rpc(log(), "python").stdout);
    assert.ok(JSON.stringify(step.steps).includes(JSON.stringify(output.stdout)));
    assert.equal(effects(), 1);
  } finally {
    process.chdir(original);
  }
});

void test("daemon respects caller cwd and does not start a mixed mutation batch", async (t) => {
  const { dir, start } = isolatedTs(t);
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  const { remote } = await client(dir);
  process.env.HOME = home;
  const call = {
    ...log(),
    cwd: options.cwd,
    params: { command: "log", argv: ["--assets", state + "/assets.yaml", ...log().params.argv] },
  };
  const batch = JSON.stringify([
    call,
    {
      jsonrpc: "2.0",
      method: "query",
      id: 2,
      cwd: options.cwd,
      params: { command: "scope", argv: ["--help"] },
    },
  ]);
  const refused = await remote(batch, undefined, 20000);
  assert.ok((refused ?? "").includes("RPC requires Python"), refused);
  assert.equal(existsSync(root), false);
  assert.equal(effects(), 0);
  const reply = await remote(JSON.stringify(call), undefined, 20000);
  assert.equal(effects(), 1, reply);
  assert.equal(reply, rpc(call, "python").stdout);
  assert.equal(effects(), 1);
});
