import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { spawn, type ChildProcess } from "../process-timeout.fixture.ts";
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

const alive = (pid: string): boolean => {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
};

// A killed process stays visible to kill(pid, 0) until its parent, or init after the parent is
// gone, reaps it. Poll briefly instead of asserting at the instant the adapter exits.
async function gone(pid: string): Promise<boolean> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (!alive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

async function waitFor(path: string): Promise<string> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (existsSync(path)) return readFileSync(path, "utf8");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`${path} never appeared`);
}

// A harness that leaves a descendant behind (same process group) and reports where it runs.
function sleeper(name: string, exitAfter: boolean): string {
  const script = join(scratch, `${name}.mjs`);
  const ready = join(scratch, `${name}.ready`);
  writeFileSync(
    script,
    `import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
const helper = spawn("sleep", ["60"], { stdio: ["ignore", "inherit", "ignore"] });
writeFileSync(${JSON.stringify(ready + ".tmp")}, process.cwd() + " " + process.pid + " " + helper.pid);
renameSync(${JSON.stringify(ready + ".tmp")}, ${JSON.stringify(ready)});
if (${String(exitAfter)}) process.exit(0);
setInterval(() => undefined, 1000);
`,
  );
  process.env.AO_EVALS_HARNESS = `${process.execPath} ${script}`;
  return ready;
}

function adapterGroup(): ChildProcess {
  // The runner starts the adapter detached, as the leader of its own process group.
  const child = spawn(process.execPath, [adapter], {
    stdio: ["pipe", "ignore", "pipe"],
    detached: true,
  });
  child.stdin.end(JSON.stringify({ scenario: "board-json", mode: "cli", prompt: "p", trial: 1 }));
  return child;
}

await test("SIGTERM stops the harness and its descendants and removes the sandbox", async () => {
  const ready = sleeper("sigterm", false);
  const child = adapterGroup();
  const [cwd = "", pid = "", helper = ""] = (await waitFor(ready)).split(" ");
  assert.ok(existsSync(cwd));
  child.kill("SIGTERM");
  const [code] = (await once(child, "exit")) as [number | null];
  assert.notEqual(code, 0);
  assert.equal(existsSync(cwd), false);
  assert.equal(await gone(pid), true);
  assert.equal(await gone(helper), true);
});

await test("a harness that exits leaves no descendant running", async () => {
  const ready = sleeper("leftover", true);
  const child = adapterGroup();
  let err = "";
  child.stderr?.on("data", (chunk: Buffer) => (err += String(chunk)));
  const [code] = (await once(child, "exit")) as [number | null];
  assert.equal(code, 0, err);
  const [cwd = "", , helper = ""] = (await waitFor(ready)).split(" ");
  assert.equal(existsSync(cwd), false);
  assert.equal(await gone(helper), true);
});

await test("a failing harness does not leak its stderr (it may print its environment)", async () => {
  const script = join(scratch, "noisy.mjs");
  writeFileSync(script, 'console.error("TOKEN=" + "s3cr3t-value"); process.exit(4);');
  process.env.AO_EVALS_HARNESS = `${process.execPath} ${script}`;
  const child = adapterGroup();
  let err = "";
  child.stderr?.on("data", (chunk: Buffer) => (err += String(chunk)));
  const [code] = (await once(child, "exit")) as [number | null];
  assert.equal(code, 1);
  assert.ok(err.includes("action: "), err);
  assert.equal(err.includes("s3cr3t-value"), false, err);
});

await test("the recording proxy exits when its server exits, with the client still connected", async () => {
  const config = join(scratch, "proxy.json");
  writeFileSync(
    config,
    JSON.stringify({
      log: join(scratch, "proxy.log"),
      env: {},
      orch: [],
      server: [process.execPath, "-e", "process.exit(2)"],
      cwd: scratch,
    }),
  );
  const proxy = spawn(process.execPath, [join(import.meta.dirname, "mcp-record.ts"), config], {
    stdio: ["pipe", "ignore", "ignore"],
  });
  const done = once(proxy, "exit");
  const timer = setTimeout(() => proxy.kill("SIGKILL"), 8000);
  const [code, signal] = (await done) as [number | null, string | null];
  clearTimeout(timer);
  assert.equal(signal, null, "the proxy had to be killed: it stayed open");
  assert.equal(code, 2);
});

await test("a helper in another session that holds stdout does not keep the adapter alive", async (t) => {
  const script = join(scratch, "detached-helper.mjs");
  const ready = join(scratch, "detached-helper.pid");
  writeFileSync(
    script,
    `import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
const helper = spawn("sleep", ["60"], { detached: true, stdio: ["ignore", "inherit", "ignore"] });
writeFileSync(${JSON.stringify(ready + ".tmp")}, String(helper.pid));
renameSync(${JSON.stringify(ready + ".tmp")}, ${JSON.stringify(ready)});
helper.unref();
process.exit(0);
`,
  );
  process.env.AO_EVALS_HARNESS = `${process.execPath} ${script}`;
  const child = adapterGroup();
  const exited = once(child, "exit", { signal: AbortSignal.timeout(10_000) }); // timeout-contract: exit before the detached helper closes stdout at 60 seconds
  const pid = await waitFor(ready);
  t.after(() => {
    if (alive(pid)) process.kill(Number(pid));
  });
  assert.equal((await exited)[0], 0);
  assert.ok(alive(pid), "the adapter returned while the helper still held stdout");
});

await test("a missing ps does not stop the sandbox from being removed", async () => {
  const ready = join(scratch, "no-ps.ready");
  const script = join(scratch, "no-ps.mjs");
  writeFileSync(
    script,
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(ready)}, process.cwd());\n`,
  );
  process.env.AO_EVALS_HARNESS = `${process.execPath} ${script}`;
  const empty = join(scratch, "empty-path");
  mkdirSync(empty, { recursive: true });
  const child = spawn(process.execPath, [adapter], {
    stdio: ["pipe", "ignore", "pipe"],
    detached: true,
    env: { ...process.env, PATH: empty },
  });
  child.stdin.end(JSON.stringify({ scenario: "board-json", mode: "cli", prompt: "p", trial: 1 }));
  let err = "";
  child.stderr.on("data", (chunk: Buffer) => (err += String(chunk)));
  const [code] = (await once(child, "exit")) as [number | null];
  assert.equal(code, 0, err);
  assert.equal(existsSync(readFileSync(ready, "utf8")), false);
});

await test("a harness that leaves a read-only directory does not leave the sandbox behind", async () => {
  const ready = join(scratch, "readonly.ready");
  const script = join(scratch, "readonly.mjs");
  writeFileSync(
    script,
    `import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
mkdirSync(process.env.HOME + "/cache");
writeFileSync(process.env.HOME + "/cache/file", "x");
chmodSync(process.env.HOME + "/cache", 0o555);
writeFileSync(${JSON.stringify(ready)}, process.cwd());
`,
  );
  process.env.AO_EVALS_HARNESS = `${process.execPath} ${script}`;
  const child = adapterGroup();
  let err = "";
  child.stderr?.on("data", (chunk: Buffer) => (err += String(chunk)));
  const [code] = (await once(child, "exit")) as [number | null];
  assert.equal(code, 0, err);
  assert.equal(existsSync(readFileSync(ready, "utf8")), false);
});
