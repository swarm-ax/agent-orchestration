// The published Node bundle runs from the engine cache, far from the skill and the checkout (#3379).
// Each case starts a transport for real from such an install.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { install, run, sha256 } from "./installed-bundle.fixture.ts";

const past = { name: "orch_query", arguments: { op: "history" } };
/** The command status of the tool call `id`. */
const toolStatus = (stdout: string, id: number): unknown =>
  (
    lines(stdout).find((reply) => reply.id === id)?.result?.structuredContent as
      | { status?: number }
      | undefined
  )?.status;

type Reply = { id?: unknown; result?: Record<string, unknown>; error?: unknown };
const lines = (text: string): Reply[] =>
  text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Reply);
const request = (id: number, method: string, params: object = {}) =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";

await test("the installed Node bundle starts every transport", { timeout: 180_000 }, async (t) => {
  // Short: the daemon socket lives below it.
  const root = mkdtempSync(join(tmpdir(), "ao-ib-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const previous = process.umask(0o077);
  t.after(() => process.umask(previous));
  const { orch, env } = await install(root);
  const usage = { command: "plan-check", argv: [] };

  await t.test("mcp answers initialize, tools/list and a call", async () => {
    const reply = await run(
      orch,
      ["mcp"],
      env,
      request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {} }) +
        request(2, "tools/list") +
        request(3, "tools/call", {
          name: "orch_query",
          arguments: { op: "check", extra: ["--help"] },
        }) +
        request(4, "tools/call", past),
    );
    assert.equal(reply.status, 0, reply.stderr);
    const [initialized, listed, called] = lines(reply.stdout).sort(
      (a, b) => Number(a.id) - Number(b.id),
    );
    const version = readFileSync(join(root, "skill", "SKILL.md"), "utf8").split('version: "')[1];
    assert.equal(
      (initialized?.result?.serverInfo as { version?: string } | undefined)?.version,
      version?.split('"')[0],
      reply.stdout,
    );
    assert.ok(((listed?.result?.tools ?? []) as unknown[]).length > 0, reply.stdout);
    // The usage comes from a TypeScript worker that the bundle spawned from itself.
    assert.match(JSON.stringify(called?.result), /usage: orch.py check/u, reply.stdout);
    // `history` defers to Python, over the bridge that the bundle carries.
    assert.equal(toolStatus(reply.stdout, 4), 0, reply.stdout);
  });

  const deferred = { command: "history", argv: ["--ledger", join(root, "empty.jsonl")] };

  await t.test("--rpc answers a query", async () => {
    const reply = await run(orch, ["--rpc"], env, request(1, "query", usage));
    assert.equal(reply.status, 0, reply.stderr);
    assert.match(reply.stdout, /usage: orch.py plan-check/u, reply.stderr);
    const python = await run(orch, ["--rpc"], env, request(2, "query", deferred));
    assert.match(python.stdout, /"status":0/u, python.stdout + python.stderr);
  });

  await t.test("pipe runs its steps", async () => {
    const spec = join(root, "spec.json");
    writeFileSync(
      spec,
      JSON.stringify({
        steps: [
          { id: "history", operation: "history", args: { ledger: join(root, "empty.jsonl") } },
        ],
      }),
    );
    const reply = await run(orch, ["pipe", spec, "--json"], env);
    assert.equal(reply.status, 0, reply.stdout + reply.stderr);
  });

  await t.test("daemon serves --rpc and HTTP", async () => {
    const config = join(env.HOME ?? "", ".config", "agent-orchestration");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "assets.yaml"), "preferences:\n  daemon:\n    mode: on\n");
    const child = spawn("sh", [orch, "daemon", "--foreground", "--http-port", "0"], {
      env,
      cwd: env.HOME,
    });
    let output = "";
    child.stdout.on("data", (text) => (output += String(text)));
    child.stderr.on("data", (text) => (output += String(text)));
    const closed = once(child, "close");
    try {
      const runtime = join(env.XDG_RUNTIME_DIR ?? "", "ao", "orchd.runtime.json");
      for (let tries = 0; !existsSync(runtime); tries += 1) {
        assert.ok(tries < 300 && child.exitCode === null, "the daemon did not start: " + output);
        await delay(100);
      }
      const reply = await run(orch, ["--rpc"], env, request(1, "daemon.health"));
      assert.equal(reply.status, 0, reply.stdout + reply.stderr + output);
      assert.ok(reply.stdout.includes(`"pid":${String(child.pid)}`), reply.stdout + output);
      const query = await run(orch, ["--rpc"], env, request(2, "query", usage));
      assert.match(query.stdout, /usage: orch.py plan-check/u, query.stderr + output);
      const http = JSON.parse(readFileSync(runtime, "utf8")) as {
        http_url: string;
        token: string;
        engine_version: string;
        schema_hash: string;
      };
      // The documented value: SHA-256 of the contract file as committed (engine/README.md).
      const wire = readFileSync(new URL("../contracts/wire-v1.json", import.meta.url));
      assert.equal(http.schema_hash, sha256(wire));
      const answered = await fetch(http.http_url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${http.token}`,
          "content-type": "application/json",
          "x-orch-client-version": http.engine_version,
          accept: "application/json, text/event-stream",
        },
        body: request(3, "query", usage),
      });
      assert.match(await answered.text(), /usage: orch.py plan-check/u);
      const tools = await run(
        orch,
        ["mcp"],
        env,
        request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {} }) +
          request(4, "tools/call", past),
      );
      assert.equal(toolStatus(tools.stdout, 4), 0, tools.stdout + tools.stderr + output);
      assert.equal(child.exitCode, null, output);
    } finally {
      child.kill("SIGTERM");
      await closed;
    }
  });

  await t.test("a missing runtime is named, not handed to orch.py", async () => {
    const old = join(root, "node");
    writeFileSync(old, "#!/bin/sh\necho v22.14.0\n", { mode: 0o700 });
    const empty = { ...env, XDG_CACHE_HOME: join(root, "no-cache"), AO_OFFLINE: "1" };
    for (const [missing, expected] of [
      [{ ...env, AO_NODE: old }, /requires Node 26\+ \(found: v22\.14\.0\)\n.*AO_NODE/u],
      [empty, /Node bundle \(not found\)\n.*AO_NODE.*orch" install/u],
    ] as const) {
      const reply = await run(orch, ["mcp"], missing);
      assert.equal(reply.status, 1, reply.stdout);
      assert.match(reply.stderr, expected);
    }
  });

  await t.test("a daemon on the Python backend serves over the bridge", async () => {
    const python = { ...env, AO_DAEMON_BACKEND: "python" };
    const child = spawn("sh", [orch, "daemon", "--foreground"], { env: python, cwd: env.HOME });
    let output = "";
    child.stdout.on("data", (text) => (output += String(text)));
    child.stderr.on("data", (text) => (output += String(text)));
    const closed = once(child, "close");
    try {
      for (let tries = 0; !output.includes("listening "); tries += 1) {
        assert.ok(tries < 300 && child.exitCode === null, "the daemon did not start: " + output);
        await delay(100);
      }
      const reply = await run(orch, ["--rpc"], python, request(1, "query", deferred));
      assert.match(reply.stdout, /"status":0/u, reply.stdout + reply.stderr + output);
      assert.equal(child.exitCode, null, output);
    } finally {
      child.kill("SIGTERM");
      await closed;
    }
  });
});
