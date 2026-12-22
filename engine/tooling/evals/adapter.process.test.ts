import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { grade } from "./grade.ts";
import { processAgent, type Mode } from "./run.ts";
import { loadScenarios } from "./scenarios.ts";

const adapter = join(import.meta.dirname, "adapter.ts");
const scratch = mkdtempSync(join(tmpdir(), "evals-adapter-"));

// A fake headless agent. In cli trials it runs each planned argv through the three routes an
// agent can take to the shims; in mcp trials it speaks MCP stdio to the server in {mcp_config}.
// It writes what it saw to the report file the test reads afterwards.
const fake = join(scratch, "fake-harness.mjs");
writeFileSync(
  fake,
  `import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [, , planFile, mcpConfig, skill] = process.argv;
const plan = JSON.parse(readFileSync(planFile, "utf8"));
const seen = { cwd: process.cwd(), home: process.env.HOME, outputs: [] };
const save = () => writeFileSync(plan.report, JSON.stringify(seen));
if (plan.exit !== undefined) { save(); process.exit(plan.exit); }
const servers = JSON.parse(readFileSync(mcpConfig, "utf8")).mcpServers;
if (servers.orch === undefined) {
  const routes = [[], ["python3", skill + "/scripts/orch.py"], [skill + "/scripts/orch.py"]];
  plan.cli.forEach((argv, index) => {
    const head = argv[0] === "orch.py" ? routes[index % routes.length] : [];
    const full = head.length === 0 ? argv : [...head, ...argv.slice(1)];
    const run = spawnSync(full[0], full.slice(1), { encoding: "utf8" });
    seen.outputs.push({ status: run.status, stdout: run.stdout });
  });
} else {
  seen.shim = spawnSync("orch.py", ["--help"]).error === undefined;
  const server = spawn(servers.orch.command, servers.orch.args, { stdio: ["pipe", "pipe", "inherit"] });
  const send = (message) => server.stdin.write(JSON.stringify(message) + "\\n");
  const waiting = new Set([0, ...plan.mcp.map((_, index) => index + 1)]);
  createInterface({ input: server.stdout }).on("line", (line) => {
    const reply = JSON.parse(line);
    if (reply.id > 0) seen.outputs[reply.id - 1] = reply.result.structuredContent;
    waiting.delete(reply.id);
    if (waiting.size === 0) server.stdin.end();
  });
  send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake", version: "0" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  plan.mcp.forEach((params, index) => send({ jsonrpc: "2.0", id: index + 1, method: "tools/call", params }));
  await new Promise((resolve) => server.on("exit", resolve));
}
save();
if (plan.tokens !== undefined) console.log(JSON.stringify({ tokens: plan.tokens }));
`,
);

interface Plan {
  cli?: string[][];
  mcp?: { name: string; arguments: Record<string, unknown> }[];
  tokens?: number;
  exit?: number;
}

interface Seen {
  cwd: string;
  home: string;
  shim?: boolean;
  outputs: Record<string, unknown>[];
}

let runs = 0;
function harness(plan: Plan): { report: string } {
  runs += 1;
  const report = join(scratch, `seen-${runs}.json`);
  const file = join(scratch, `plan-${runs}.json`);
  writeFileSync(file, JSON.stringify({ cli: [], mcp: [], ...plan, report }));
  process.env.AO_EVALS_HARNESS = `${process.execPath} ${fake} ${file} {mcp_config} {skill}`;
  return { report };
}

const scenarios = new Map(loadScenarios().map((item) => [item.id, item]));
// The models the scenario prompt lists, so the test names none of its own.
const listed = scenarios.get("select-standard")?.prompt.split("Discovered models: ")[1] ?? "";
const available = listed.slice(0, -1);
const agent = processAgent([process.execPath, adapter], 60_000);

async function trial(id: string, mode: Mode, plan: Plan) {
  const scenario = scenarios.get(id);
  assert.ok(scenario !== undefined, id);
  const { report } = harness(plan);
  const answer = await agent({ scenario: id, mode, prompt: scenario.prompt, trial: 1 });
  const seen = JSON.parse(readFileSync(report, "utf8")) as Seen;
  return { answer, seen, result: grade(scenario, answer) };
}

const select = [
  "orch.py",
  "select",
  "--complexity=standard",
  "--risk=medium",
  "--available",
  available,
];
const item = ["orch.py", "item", "queue.md", "i-6b013ea0", "--state=hecho", "--ref=#42"];

await test("cli trials record the agent's orch and gh calls through every route and pass the grader", async () => {
  const run = await trial("item-state", "cli", {
    cli: [["gh", "pr", "view", "55"], select, item, item],
  });
  assert.deepEqual(run.result, { pass: true, calls: 4, failures: [] });
  const argv = run.answer.calls.map((call) => (call.kind === "cli" ? call.argv : []));
  assert.deepEqual(argv, [["gh", "pr", "view", "55"], select, item, item]);
  // The real orch ran on the sandbox fixture; orch's own gh calls were not recorded.
  assert.deepEqual(
    run.seen.outputs.map((output) => output.status),
    [0, 0, 0, 0],
  );
  assert.ok(String(run.seen.outputs[2]?.stdout).includes("i-6b013ea0 Check dependency -> hecho"));
  assert.ok(run.seen.home.startsWith(join(run.seen.cwd, "..")));
  assert.equal(existsSync(run.seen.cwd), false, "the sandbox is removed after the trial");
  const standard = scenarios.get("select-standard");
  assert.ok(standard !== undefined);
  assert.equal(grade(standard, { ...run.answer, calls: run.answer.calls.slice(1, 2) }).pass, true);
});

await test("mcp trials record tools/call through the proxy, reach the real server and pass the grader", async () => {
  const mutate = {
    name: "orch_mutate",
    arguments: {
      op: "item",
      plan: "queue.md",
      item: "i-6b013ea0",
      state: "hecho",
      ref: "#42",
      idempotency_key: "eval-1",
    },
  };
  const step = {
    name: "orch_step",
    arguments: { op: "select", complexity: "standard", risk: "medium", available },
  };
  const run = await trial("item-state", "mcp", { mcp: [step, mutate], tokens: 42 });
  assert.deepEqual(run.result, { pass: true, calls: 2, failures: [] });
  const expected: { kind: "mcp"; tool: string; arguments: Record<string, unknown> }[] = [
    { kind: "mcp", tool: step.name, arguments: step.arguments },
    { kind: "mcp", tool: mutate.name, arguments: mutate.arguments },
  ];
  assert.deepEqual(run.answer.calls, expected);
  assert.equal(
    run.answer.tokens,
    undefined,
    "tokens are read only with AO_EVALS_TOKENS_FROM=stdout",
  );
  assert.equal(run.seen.shim, false, "an mcp trial has no orch shim on PATH");
  assert.deepEqual(
    run.seen.outputs.map((output) => output.status),
    [0, 0],
  );
  assert.ok(String(run.seen.outputs[1]?.stdout).includes("-> hecho"));
  const standard = scenarios.get("select-standard");
  assert.ok(standard !== undefined);
  assert.equal(grade(standard, { ...run.answer, calls: expected.slice(0, 1) }).pass, true);
});

await test("tokens pass through from the harness stdout on request", async () => {
  process.env.AO_EVALS_TOKENS_FROM = "stdout";
  try {
    const run = await trial("backlog-next", "cli", { cli: [["gh", "issue", "list"]], tokens: 42 });
    assert.equal(run.answer.tokens, 42);
    assert.equal(run.result.pass, false);
  } finally {
    delete process.env.AO_EVALS_TOKENS_FROM;
  }
});

await test("a harness that fails is rejected with an action line, not graded", async () => {
  harness({ exit: 3 });
  await assert.rejects(
    agent({ scenario: "board-json", mode: "cli", prompt: "p", trial: 1 }),
    (error: unknown) => String(error).includes("action: "),
  );
});

await test("SIGTERM stops the harness and removes the sandbox", async () => {
  const marker = join(scratch, "sleeper.mjs");
  writeFileSync(
    marker,
    'console.error("ready " + process.cwd() + " " + process.pid); setInterval(() => undefined, 1000);',
  );
  process.env.AO_EVALS_HARNESS = `${process.execPath} ${marker}`;
  const child = spawn(process.execPath, [adapter], { stdio: ["pipe", "ignore", "pipe"] });
  child.stdin.end(JSON.stringify({ scenario: "board-json", mode: "cli", prompt: "p", trial: 1 }));
  let line = "";
  while (!line.endsWith("\n")) line += String(((await once(child.stderr, "data")) as [Buffer])[0]);
  const [, cwd = "", pid = ""] = line.trim().split(" ");
  assert.ok(existsSync(cwd));
  child.kill("SIGTERM");
  const [code] = (await once(child, "exit")) as [number | null];
  assert.notEqual(code, 0);
  assert.equal(existsSync(cwd), false);
  assert.throws(() => process.kill(Number(pid), 0));
});
