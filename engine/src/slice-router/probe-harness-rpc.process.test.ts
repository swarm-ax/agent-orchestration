import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { client, isolate } from "../../tooling/daemon-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { record } from "../contracts.ts";
import { copies, snapshot } from "../host/probe-argv.fixture.ts";
import {
  assets,
  bridge,
  common,
  env,
  json,
  live,
  node,
  raceHook,
  run,
} from "./probe-harness.fixture.ts";

const mcp = (args: Record<string, unknown>) => ({
  jsonrpc: "2.0",
  id: "probe",
  method: "tools/call",
  params: { name: "orch_query", arguments: { op: "probe", ...args } },
});
const rpc = (argv: readonly string[], harness: string) => ({
  jsonrpc: "2.0",
  id: "probe",
  method: "mutate",
  params: { command: "probe", argv, harness },
});

void test("daemon mutation uses the RPC harness over both caller and server signals", async (t) => {
  const { dir, start } = isolate(t);
  const { ts, py } = copies(t);
  writeFileSync(join(py, "assets.yaml"), assets);
  writeFileSync(join(ts, "assets.yaml"), assets);
  writeFileSync(join(dir, "assets.yaml"), "version: 1\nproviders:\n");
  const request = JSON.stringify(rpc(live, "codex"));
  const expected = run("python3", ["-I", "-B", bridge], py, env(py), request);
  assert.equal(expected.status, 0, expected.stderr);
  process.env.AO_DAEMON_BACKEND = "ts";
  process.env.PATH = dir;
  process.env.AGENT_ORCHESTRATION_HARNESS = "server";
  process.env.AGENT_ORCHESTRATION_ASSETS = join(ts, "assets.yaml");
  process.env.NODE_OPTIONS = raceHook;
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(15_000) });
  process.env.AGENT_ORCHESTRATION_HARNESS = "t3";
  process.env.HOME = ts;
  const prior = process.cwd();
  t.after(() => process.chdir(prior));
  process.chdir(ts);
  const { remote } = await client(dir);
  const send = (raw: string) => remote(raw, undefined, PROCESS_HANG_TIMEOUT_MS);
  const keyed = JSON.stringify(rpc([...live, "--idempotency-key=fixture"], "codex"));
  const unavailable = await send(keyed);
  assert.ok(unavailable?.includes("Python unavailable") === true, unavailable);
  assert.equal(readFileSync(join(ts, "assets.yaml"), "utf8"), assets);
  assert.ok(!existsSync(join(ts, "sampler-calls")));
  assert.deepEqual(
    JSON.parse((await send(request)) ?? "null"),
    JSON.parse(expected.stdout.replaceAll(py, ts)),
  );
  assert.deepEqual(readFileSync(join(ts, "assets.yaml")), readFileSync(join(py, "assets.yaml")));
  assert.equal(readFileSync(join(ts, "sampler-calls"), "utf8"), "sample\n");
  writeFileSync(join(ts, "assets.yaml"), assets);
  process.env.PROBE_RACE = "1";
  const reply = json((await send(request)) ?? "null");
  assert.deepEqual(reply.result, {
    status: 1,
    stdout:
      "action: assets changed during write; rerun orch.py --harness codex probe " +
      live.join(" ") +
      "\n",
    stderr: "",
  });
  assert.equal(readFileSync(join(dir, "assets.yaml"), "utf8"), "version: 1\nproviders:\n");
});

void test("blank probe paths keep the Python error on stdin RPC and the daemon", async (t) => {
  const { dir, start } = isolate(t);
  const { ts, py } = copies(t);
  for (const cwd of [ts, py]) writeFileSync(join(cwd, "assets.yaml"), assets);
  const before = snapshot(ts);
  process.env.AO_DAEMON_BACKEND = "ts";
  process.env.AGENT_ORCHESTRATION_ASSETS = join(ts, "assets.yaml");
  process.env.AO_OFFLINE = "1";
  process.env.NODE_OPTIONS = raceHook;
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(15_000) });
  process.env.HOME = ts;
  const prior = process.cwd();
  t.after(() => process.chdir(prior));
  process.chdir(ts);
  const { remote } = await client(dir);
  const send = (raw: string) => remote(raw, undefined, PROCESS_HANG_TIMEOUT_MS);

  for (const [flag, argv] of [
    ["--ledger", ["--ledger="]],
    ["--ledger", ["--ledger", ""]],
    ["--catalog", ["--catalog="]],
    ["--catalog", ["--catalog", "  "]],
    ["--assets", ["--assets", ""]],
  ] as const) {
    await t.test(JSON.stringify(argv), async () => {
      const request = JSON.stringify(rpc(argv, "codex"));
      const oracle = run("python3", ["-I", "-B", bridge], py, env(py), request);
      assert.equal(oracle.status, 0, oracle.stderr);
      const expected = json(oracle.stdout);
      assert.deepEqual(expected.error, {
        code: -32602,
        message: "Invalid params",
        data: `${flag} requires a non-empty path`,
      });
      const stdio = node(["--rpc"], ts, { ...env(ts), NODE_OPTIONS: raceHook }, request);
      assert.equal(stdio.status, 0, stdio.stderr);
      assert.equal(stdio.stderr, oracle.stderr);
      assert.deepEqual(
        { stdio: json(stdio.stdout), daemon: json((await send(request)) ?? "null") },
        { stdio: expected, daemon: expected },
      );
    });
  }
  const query = JSON.stringify({ ...rpc(["--ledger="], "codex"), method: "query" });
  const refusal = node(["--rpc"], ts, { ...env(ts), PATH: ts }, query);
  assert.equal(refusal.status, 0, refusal.stderr);
  assert.deepEqual(json(refusal.stdout).error, {
    code: -32602,
    message: "Use mutate for commands that can write state",
  });
  assert.deepEqual(snapshot(ts), before);
  assert.deepEqual(snapshot(py), before);
});

void test("stdio MCP keeps the Python dispatcher error for blank paths in extra", (t) => {
  const { ts } = copies(t);
  const before = snapshot(ts);
  for (const extra of [["--ledger="], ["--catalog", "  "]]) {
    const input = JSON.stringify(mcp({ harness: "codex", extra })) + "\n";
    const result = node(["mcp"], ts, { ...env(ts), NODE_OPTIONS: raceHook }, input);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(json(result.stdout).result, {
      content: [{ type: "text", text: "Invalid params" }],
      structuredContent: { op: "probe", status: 1, stderr: "Invalid params" },
      isError: true,
    });
    assert.deepEqual(snapshot(ts), before);
  }
});

void test("stdio MCP forwards a global harness to the real RPC worker", (t) => {
  const { ts, py } = copies(t);
  for (const cwd of [ts, py]) writeFileSync(join(cwd, "assets.yaml"), assets);
  const expected = run(
    "python3",
    ["-I", "-B", bridge],
    py,
    env(py),
    JSON.stringify(rpc(live, "codex")),
  );
  assert.equal(expected.status, 0, expected.stderr);
  const messages = JSON.stringify(mcp({ harness: "codex", available: "route:m", extra: common }));
  const result = node(["mcp"], ts, { ...env(ts), PATH: ts, AO_ALLOW_PYTHON: "0" }, messages + "\n");
  assert.equal(result.status, 0, result.stderr);
  const reply = json(result.stdout).result;
  assert.ok(record(reply), result.stdout);
  const { structuredContent, isError } = reply;
  assert.equal(isError, false, result.stdout);
  const oracle = json(expected.stdout.replaceAll(py, ts)).result;
  assert.ok(record(oracle), expected.stdout);
  const { stderr: _, ...expectedContent } = oracle;
  assert.deepEqual(structuredContent, { op: "probe", ...expectedContent });
  assert.deepEqual(snapshot(ts), snapshot(py));
  writeFileSync(join(ts, "assets.yaml"), assets);
  const raced = node(
    ["mcp"],
    ts,
    {
      ...env(ts),
      PATH: ts,
      AO_ALLOW_PYTHON: "0",
      NODE_OPTIONS: raceHook,
      PROBE_RACE: "1",
    },
    messages + "\n",
  );
  assert.equal(raced.status, 0, raced.stderr);
  const racedReply = json(raced.stdout).result;
  assert.ok(record(racedReply) && record(racedReply.structuredContent), raced.stdout);
  assert.equal(
    racedReply.structuredContent.stdout,
    "action: assets changed during write; rerun orch.py --harness codex probe " +
      live.join(" ") +
      "\n",
  );
});
