// Differential: every fixture through the Node shim (run.sh) and through `orch hook pre-tool-use`
// via the real src/native.ts entry, plus the compiled executable when ORCH_BIN names one.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { availableParallelism } from "node:os";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";
import { polls, processCases, safe } from "./fixtures.ts";

type Run = { status: number | null; stderr: string };
type Input = string | string[];
type Case = { input: Input; env: NodeJS.ProcessEnv; expected: 0 | 2; label: string };

const shim = fileURLToPath(new URL("./run.sh", import.meta.url));
const entry = fileURLToPath(new URL("../../src/native.ts", import.meta.url));
const nativeBin = process.env.ORCH_BIN;
const base = { ...process.env, AO_CMD_GUARD: "1", AO_GITHUB_POLL: "" };

// An array is written chunk by chunk with a pause, so the hook sees stdin arrive in pieces.
function write(stdin: NodeJS.WritableStream, input: Input) {
  const [first, ...rest] = typeof input === "string" ? [input] : input;
  if (rest.length === 0) return void stdin.end(first ?? "");
  stdin.write(first ?? "");
  setTimeout(() => write(stdin, rest), 200);
}

function run(file: string, args: string[], input: Input, env: NodeJS.ProcessEnv): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      env: { ...base, ...env },
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stderr }));
    child.stdin.on("error", () => undefined);
    write(child.stdin, input);
  });
}

// The harness reads only the exit status (0 or 2) and, on 2, stderr.
function decision(result: Run) {
  return result.status === 2 ? { status: 2, stderr: result.stderr } : { status: 0, stderr: "" };
}

async function pool<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      const item = items[index];
      if (item !== undefined) results[index] = await work(item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, availableParallelism()) }, worker));
  return results;
}

const event = (command: string, tool_name = "Bash") =>
  JSON.stringify({ tool_name, tool_input: { command } });
const optIn = { AO_GITHUB_POLL: "user-requested" };
const events: Omit<Case, "label">[] = [
  ...safe.map((command) => ({ input: event(command), env: {}, expected: 0 as const })),
  ...processCases.map((command) => ({ input: event(command), env: optIn, expected: 2 as const })),
  ...polls.map((command) => ({ input: event(command, "Monitor"), env: {}, expected: 2 as const })),
  { input: event("gh run watch", "Monitor"), env: optIn, expected: 0 },
  { input: event("pkill node", "Edit"), env: {}, expected: 0 },
  { input: event("pkill node"), env: { AO_CMD_GUARD: "0" }, expected: 0 },
  { input: "{broken", env: {}, expected: 0 },
  { input: "", env: {}, expected: 0 },
  { input: "[]", env: {}, expected: 0 },
  { input: event(`echo '${"a".repeat(256 * 1024)}'; pkill node`), env: {}, expected: 2 },
  {
    input: [event("pkill node").slice(0, 30), event("pkill node").slice(30)],
    env: {},
    expected: 2,
  },
];
const cases: Case[] = events.map((item) => ({
  ...item,
  label: `${String(item.input).slice(0, 80)} ${JSON.stringify(item.env)}`,
}));

// The Node entry pays TypeScript startup per call, so it replays every eighth suite command plus
// all edge events; the in-process differential in hook.test.ts covers the whole corpus.
const edges = 8;
const sampled = cases.filter((_, index) => index % 8 === 0 || index >= cases.length - edges);

async function compare(file: string, args: string[], items: Case[]) {
  const results = await pool(items, async (item) => {
    const [old, next] = await Promise.all([
      run("sh", [shim], item.input, item.env),
      run(file, [...args, "hook", "pre-tool-use"], item.input, item.env),
    ]);
    return { item, old: decision(old), next: decision(next), raw: next.status };
  });
  for (const { item, old, next, raw } of results) {
    assert.deepEqual(next, old, item.label);
    assert.equal(next.status, item.expected, item.label);
    assert.ok(raw === 0 || raw === 2, `${item.label}: exit ${raw}`);
  }
}

await test("Node entry matches the shim on sampled fixtures and every edge event", () =>
  compare(process.execPath, [entry], sampled));
if (nativeBin !== undefined) {
  await test("compiled executable matches the shim on every fixture", () =>
    compare(nativeBin, [], cases));
}
await test("extra arguments print usage and fail open with exit 1", async () => {
  const result = await run(process.execPath, [entry, "hook", "pre-tool-use", "x"], "{}", {});
  assert.equal(result.status, 1);
  assert.match(result.stderr, /usage: orch hook pre-tool-use/u);
});

// Edge stdio shapes, bounded by a timeout so a hang fails fast: a closed fd 0 allows like the shim,
// and a failed stderr write still blocks.
const targets: [string, string[]][] = [[process.execPath, [entry]]];
if (nativeBin !== undefined) targets.push([nativeBin, []]);
for (const [file, args] of targets) {
  const label = file === process.execPath ? "Node entry" : "compiled executable";
  await test(`${label}: closed stdin exits at once and allows`, () => {
    const script = 'exec 0<&-; exec "$@" hook pre-tool-use';
    const result = spawnSync("sh", ["-c", script, "sh", file, ...args], {
      env: base,
      stdio: ["ignore", "ignore", "pipe"],
      timeout: 10_000, // timeout-contract: closed stdin must allow promptly
    });
    assert.equal(result.signal, null, "hook did not exit");
    assert.equal(result.status, 0);
  });
  await test(`${label}: a failed stderr write still blocks with exit 2`, (t) => {
    const full = openSync("/dev/full", "w");
    t.after(() => closeSync(full));
    const result = spawnSync(file, [...args, "hook", "pre-tool-use"], {
      env: base,
      input: event("pkill node"),
      stdio: ["pipe", "ignore", full],
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(result.status, 2);
  });
}
