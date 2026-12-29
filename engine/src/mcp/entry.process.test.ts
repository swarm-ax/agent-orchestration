import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { record } from "../contracts.ts";
import { ops } from "./ops.ts";

const entry = fileURLToPath(new URL("./entry.ts", import.meta.url));
const repository = fileURLToPath(new URL("../../..", import.meta.url));
import { PROCESS_HANG_TIMEOUT_MS, spawnSync } from "../../tooling/process-timeout.fixture.ts";

type Json = Record<string, unknown>;

const json = (value: unknown): Json => {
  assert.ok(record(value), "expected an object");
  return value;
};

function session(
  messages: unknown[],
  env: NodeJS.ProcessEnv = {},
  timeout = 10_000, // timeout-contract: prove call expiration before the 30-second fixture exits
) {
  const input = messages.map((message) => JSON.stringify(message)).join("\n") + "\n";
  const run = spawnSync(process.execPath, [entry], {
    input,
    encoding: "utf8",
    timeout,
    killSignal: "SIGKILL",
    cwd: repository,
    env: { ...process.env, ...env },
  });
  assert.ifError(run.error);
  const results = new Map<unknown, Json>();
  for (const line of run.stdout.split("\n").filter((row) => row !== "")) {
    const reply = json(JSON.parse(line));
    results.set(reply.id, json(reply.result));
  }
  return { results, status: run.status, stderr: run.stderr, stdout: run.stdout };
}

const call = (id: number, name: string, args: unknown) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});
const textOf = (result: Json | undefined): string =>
  String(json((json(result).content as unknown[])[0]).text);

await test("restricted stdio MCP admits TypeScript and refuses invalid selections and Python deferrals", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mcp-engine-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const assets = join(home, "assets.yaml");
  const trace = join(home, "python-called");
  const remoteTrace = join(home, "daemon-called");
  const daemon = `import { writeFileSync } from "node:fs";
    export function remote() { writeFileSync(${JSON.stringify(remoteTrace)}, "called"); }`;
  const hook = `import { registerHooks } from "node:module";
    registerHooks({ load(url, context, next) {
      if (url.endsWith("/daemon-checkout.ts"))
        return { format: "module", source: ${JSON.stringify(daemon)}, shortCircuit: true };
      return next(url, context);
    }});`;
  writeFileSync(join(home, "python3"), `#!/bin/sh\n: > "${trace}"\nexit 1\n`, { mode: 0o700 });
  const env = {
    HOME: home,
    PATH: home,
    XDG_RUNTIME_DIR: home,
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_DAEMON_BACKEND: undefined,
    AO_NO_DAEMON: "0",
    AO_ALLOW_PYTHON: "0",
    NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(hook),
  };
  const policy = call(1, "orch_query", { op: "policy", repo: repository });
  const ping = { jsonrpc: "2.0", id: 2, method: "ping" };
  writeFileSync(assets, "preferences:\n  daemon:\n    mode: on\n");
  for (const AO_ENGINE of [undefined, "ts", "hybrid"]) {
    const res = session([policy, ping], { ...env, AO_ENGINE });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.results.get(1)?.isError, false);
  }
  const denied = (message: unknown, overrides: NodeJS.ProcessEnv, action: string) => {
    const res = session([message, ping], { ...env, AO_ENGINE: undefined, ...overrides });
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(res.results.get(2), {});
    assert.equal(res.results.get(1)?.isError, true);
    assert.ok(textOf(res.results.get(1)).includes(action));
    assert.equal(existsSync(trace), false);
    assert.equal(existsSync(remoteTrace), false);
  };
  denied(
    call(1, "orch_query", { op: "policy", repo: repository, extra: ["--fixture-force-python"] }),
    { AO_ENGINE: "hybrid" },
    "unset AO_ALLOW_PYTHON",
  );
  denied(policy, { AO_ENGINE: "python" }, "remove the Python engine pin");
  denied(policy, { AO_ENGINE: "future", AO_ALLOW_PYTHON: undefined }, "unset AO_ENGINE");
  for (const [engine, action] of [
    ["python", "remove the Python engine pin"],
    ["future", "set preferences.runtime.engine"],
  ] as const) {
    const override = join(home, "override.yaml");
    writeFileSync(override, "preferences:\n  runtime:\n    engine: " + engine + "\n");
    denied(
      call(1, "orch_query", { op: "policy", repo: repository, extra: ["--assets", override] }),
      {},
      action,
    );
  }
});

await test("a stdio session lists the tools and answers real reads through Python", () => {
  const { results, status, stderr } = session([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    call(3, "orch_query", { op: "plan_check", plan: "missing-plan.md" }),
    call(4, "orch_query", { op: "policy", repo: repository }),
  ]);
  assert.equal(status, 0, stderr);
  assert.deepEqual(
    [...results.keys()].toSorted((a, b) => Number(a) - Number(b)),
    [1, 2, 3, 4],
  );
  assert.equal((json(results.get(2)).tools as unknown[]).length, 4);
  const policy = json(results.get(4)?.structuredContent);
  assert.equal(policy.status, 0);
  assert.ok(String(policy.stdout).startsWith("policy: "));
  assert.notEqual(json(results.get(3)?.structuredContent).status, 0);
});

await test("AO_MCP=0 keeps the server up with an empty tool list", () => {
  const { results, status, stderr } = session(
    [{ jsonrpc: "2.0", id: 1, method: "tools/list" }, call(2, "orch_query", { op: "board" })],
    { AO_MCP: "0" },
  );
  assert.equal(status, 0);
  assert.ok(stderr.startsWith("action: AO_MCP=0 serves no tools"));
  assert.deepEqual(results.get(1)?.tools, []);
  assert.equal(results.get(2)?.isError, true);
});

await test("an invalid setting stops startup with the next action", () => {
  const cases = [
    [
      { AO_MCP_BYTE_BUDGET: "12" },
      "action: set AO_MCP_BYTE_BUDGET to an integer from 1024 to 1048576",
    ],
    [
      { AO_MCP_CALL_TIMEOUT_MS: "soon" },
      "action: set AO_MCP_CALL_TIMEOUT_MS to an integer from 1000 to 600000",
    ],
  ] as const;
  for (const [env, expected] of cases) {
    const { status, stderr, stdout } = session([], env);
    assert.deepEqual([status, stdout], [2, ""]);
    assert.ok(stderr.startsWith(expected), stderr);
  }
});

await test("a call past the timeout fails with the next action and the server keeps answering", () => {
  const fake = mkdtempSync(join(tmpdir(), "mcp-slow-"));
  try {
    writeFileSync(join(fake, "python3"), "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
    const { results, status } = session(
      [call(1, "orch_query", { op: "policy" }), { jsonrpc: "2.0", id: 2, method: "ping" }],
      {
        AO_DAEMON_BACKEND: "python",
        AO_MCP_CALL_TIMEOUT_MS: "1000",
        PATH: `${fake}:${process.env.PATH ?? ""}`,
      },
    );
    assert.equal(status, 0);
    assert.equal(results.get(1)?.isError, true);
    assert.ok(
      textOf(results.get(1)).startsWith(
        "action: the call did not finish; check history with orch_query",
      ),
    );
    assert.deepEqual(results.get(2), {});
  } finally {
    rmSync(fake, { recursive: true, force: true });
  }
});

await test("every inline flag in the op table exists in the real CLI help", () => {
  const names = Object.keys(ops);
  const { results, status, stderr } = session(
    names.map((name, index) => call(index + 1, "orch_query", { op: "describe", name })),
    {},
    PROCESS_HANG_TIMEOUT_MS,
  );
  assert.equal(status, 0, stderr);
  names.forEach((name, index) => {
    const op = ops[name];
    const described = json(json(json(results.get(index + 1)).structuredContent).output);
    assert.equal(described.command, op?.command);
    const known = new Set(
      (described.options as { flags: string[] }[]).flatMap((option) => option.flags),
    );
    for (const flag of [...Object.values(op?.flags ?? {}), ...(op?.fixed ?? [])]) {
      assert.ok(
        known.has(flag) || String(described.usage).includes(flag),
        `${name}: ${flag} is not a flag of ${String(op?.command)}`,
      );
    }
    assert.equal(
      (described.arguments as unknown[]).length >= (op?.positional.length ?? 0) || name === "item",
      true,
      name,
    );
  });
});

await test("a guide is read through the tool and describe works against real Python", () => {
  const { results } = session([
    call(1, "orch_query", { op: "guide", topic: "escalation" }),
    call(2, "orch_query", { op: "describe", name: "board" }),
  ]);
  assert.ok(
    String(json(json(results.get(1)).structuredContent).stdout).startsWith("# Quality escalation"),
  );
  const board = json(json(json(results.get(2)).structuredContent).output);
  assert.ok(
    (board.options as { flags: string[] }[]).some((option) => option.flags.includes("--limit")),
  );
});

await test("orch mcp starts the same server from the CLI", () => {
  const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
  const run = spawnSync(process.execPath, [cli, "mcp"], {
    input: '{"jsonrpc":"2.0","id":1,"method":"ping"}\n',
    encoding: "utf8",
    cwd: repository,
    env: { ...process.env, AO_NO_DAEMON: "1" },
  });
  assert.equal(run.status, 0);
  assert.deepEqual(JSON.parse(run.stdout), { jsonrpc: "2.0", id: 1, result: {} });
});
