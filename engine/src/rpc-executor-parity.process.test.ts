import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "./parity/regex.ts";
import { comparableFile, tree } from "./slice-router/host-shape/tree.ts";

const root = mkdtempSync(join(tmpdir(), "rpc-worker-"));
after(() => rmSync(root, { recursive: true, force: true }));
const box = join(root, "box");
writeFileSync(join(root, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
const env = { HOME: box, PATH: root + ":" + (process.env.PATH ?? ""), LANG: "C.UTF-8" };
const cwd = join(box, "work");
const context = { env, cwd, umask: 0o022 };
const request = (command: string, argv: string[] = [], method = "mutate") => ({
  jsonrpc: "2.0",
  method,
  id: command,
  params: { command, argv },
});
const frame = (value: unknown, caller: unknown = context) =>
  JSON.stringify(caller) + "\t" + JSON.stringify(value) + "\n";

function run(python: boolean, input: Buffer, host: boolean | "indexed" = false) {
  rmSync(box, { recursive: true, force: true });
  mkdirSync(cwd, { recursive: true });
  if (host === "indexed") {
    const dir = join(box, ".config", "agent-orchestration");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ledger.jsonl.gates.json"), "{}");
    writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n\n- Repo-name: orchard\n");
  }
  if (host === true)
    cpSync(new URL("./slice-router/host-shape/home/", import.meta.url), box, { recursive: true });
  writeFileSync(join(cwd, "page.json"), '{"threads":[],"next":null}');
  writeFileSync(join(cwd, "empty.yaml"), "");
  const previous = tree(box);
  const start = Math.floor(Date.now() / 1000) * 1000;
  const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
  const bridge = fileURLToPath(new URL("../bridge.py", import.meta.url));
  const { status, stdout, stderr, error } = spawnSync(
    python ? "python3" : process.execPath,
    python ? ["-I", bridge, "--serve"] : [cli, "--rpc-worker"],
    { input, env, cwd: root, timeout: PROCESS_HANG_TIMEOUT_MS },
  );
  assert.ifError(error);
  const ran = { start, end: Date.now(), input: input.toString(), previous };
  const current = tree(box);
  const removed = Object.keys(previous).filter((name) => !Object.hasOwn(current, name));
  const delta = Object.entries(current)
    .filter(([name, data]) => previous[name] !== data)
    .map(([name, data]) => [name, comparableFile(name, data, ran)]);
  return { status, stderr: stderr.toString(), stdout: stdout.toString(), removed, delta };
}
function compare(input: Buffer, host = false) {
  const expected = run(true, input, host);
  assert.equal(expected.status, 0);
  assert.deepEqual(run(false, input, host), expected);
}
void test("bridge records preserve bytes, numeric types, notifications and cwd precedence", () => {
  const bad = { ...context, cwd: join(box, "absent") };
  const mixed = [null, {}, { jsonrpc: "2.0", method: "missing" }, request("severity", [], "query")];
  const lines = [
    frame(mixed),
    frame(mixed, bad),
    frame([]),
    frame({ jsonrpc: "2.0", method: "missing" }),
    frame({ ...request("severity"), id: "ñ🙂\u007f" }),
    frame(request("severity"), { cwd: box }),
    frame(request("severity"), null),
  ];
  for (const id of [
    "1e400",
    "-0.0",
    "1e-7",
    "9007199254740993",
    "9".repeat(309),
    "true",
    "NaN",
    "Infinity",
  ])
    lines.push('null\t{"jsonrpc":"2.0","method":"missing","id":' + id + "}\n");
  compare(
    Buffer.concat([
      Buffer.from(lines.join("") + 'null\t{"x":1e400}\nnull\t{\nnull\t"'),
      Buffer.from([255]),
      Buffer.from('"\nnull\t[]'),
    ]),
  );
});
void test("safe calls and refusals match without changing the caller tree", () => {
  const argv = [
    "size",
    "uncertainty",
    "deps",
    "consequences",
    "verification",
    "coordination",
  ].flatMap((key) => ["--" + key, "1"]);
  const calls = [
    request("classify", argv, "query"),
    request("classify", [], "query"),
    request("policy"),
    request("check", ["--available", "@absent"]),
    request("check", ["--assets", "empty.yaml"]),
    request("snapshot", ["--from", "t3", "absent"]),
    request("item", ["harvest", "item-7", "--json"]),
    request("severity", ["--idempotency-key=k"], "query"),
    request("snapshot", ["--from", "t3", "page.json", "--out", "never"], "query"),
    request("policy", [], "query"),
    request("check", [], "query"),
    request("log", ["--event", "friction", "--ref", "x", "--note", "n"], "query"),
  ];
  compare(Buffer.from(calls.map((call) => frame(call)).join("")));
});
void test("plan, log and snapshot effects match the bridge", () => {
  const calls = [
    request("item", ["harvest", "item-7", "--json"]),
    request("item", ["harvest", "item-7", "--state", "in progress"]),
    request("log", [
      "--event",
      "friction",
      "--ref",
      "item-7",
      "--note",
      "one line",
      "--repo",
      "orchard",
    ]),
    request("snapshot", ["--from", "t3", "page.json", "--out", "out.json"]),
  ];
  compare(Buffer.from(calls.map((call) => frame(call)).join("")), true);
});
void test("parameter and query admission runs before any handler", () => {
  const call = request("severity", [], "query");
  const cases: unknown[] = [
    { ...call, id: {} },
    { ...call, method: 2 },
    { ...call, params: null },
    { ...call, params: [] },
    ...[
      { command: "constructor" },
      { command: "severity", harness: false },
      { command: "severity", argv: [null] },
      { command: "severity", extra: true },
      { command: "severity", harness: "custom" },
      { command: "severity", harness: "--bad" },
    ].map((params) => ({ ...call, params })),
    request("scope", [], "query"),
    request("item", [], "query"),
    request("plan-check", [], "query"),
    request("snapshot", [], "query"),
    request("scope", ["--base", "HEAD", "--ref", "#1"], "query"),
    request("board", ["--json", "--reconcile"], "query"),
    request("board", [], "query"),
    request("history", [], "query"),
    request("item", ["--help"], "query"),
    request("severity", ["--idempotency-key", "bad key"]),
    request("severity", ["--idempotency-key"]),
    request("severity", ["--idempotency-key", "key"], "query"),
    request("surface", ["--idempotency-key=review"], "query"),
    [{ ...call, params: { command: "surface", argv: [null] } }, call],
  ];
  compare(Buffer.from(cases.map((c) => frame(c)).join("")));
});
void test("usage refusals defer for colour while plain replies match the bridge", () => {
  const usage = [
    request("snapshot"),
    request("plan-check", [], "query"),
    ...["severity", "policy", "check", "snapshot", "classify"].map((command) =>
      request(command, ["--idempotency-key"]),
    ),
  ];
  const blank = request("snapshot", ["--from", "t3", "page.json", "--out="]);
  const plain = run(true, Buffer.from(usage.map((call) => frame(call)).join("")));
  for (const overrides of [{}, { FORCE_COLOR: "1", NO_COLOR: "1" }]) {
    const caller = { ...context, env: { ...env, ...overrides } };
    const input = Buffer.from(usage.map((call) => frame(call, caller)).join(""));
    assert.deepEqual(run(true, input), plain);
    assert.deepEqual(run(false, input), plain);
  }
  const ansi = pythonRegex(String.raw`\\u001b\[[0-9;]+m`, "g");
  for (const overrides of [
    { FORCE_COLOR: "1" },
    { FORCE_COLOR: "0", NO_COLOR: "" },
    { FORCE_COLOR: "1", PYTHON_COLORS: "0", TERM: "dumb" },
  ]) {
    const caller = { ...context, env: { ...env, ...overrides } };
    const input = Buffer.from(usage.map((call) => frame(call, caller)).join(""));
    const oracle = run(true, input);
    assert.deepEqual({ ...oracle, stdout: oracle.stdout.replaceAll(ansi, "") }, plain);
    assert.deepEqual(run(false, input), {
      ...plain,
      stdout: '{"status":"defer"}\n'.repeat(usage.length),
    });
    compare(Buffer.from(frame(blank, caller)));
  }
});
void test("two callers resolve the same relative output separately and restore the worker mask", () => {
  const second = { env: { ...env, HOME: cwd }, cwd: box, umask: 0o077 };
  const first = request("snapshot", ["--from", "t3", "page.json", "--out", "saved.json"]);
  const other = request("snapshot", ["--from", "t3", "work/page.json", "--out", "saved.json"]);
  compare(
    Buffer.from(
      frame(first) + frame(other, second) + frame(request("severity", [], "query"), null),
    ),
  );
});
void test("valid keys defer without creating receipts or changing the oracle's duplicate and conflict inputs", () => {
  const keyed = (out: string) =>
    request("snapshot", ["--from", "t3", "page.json", "--out", out, "--idempotency-key=fixture"]);
  const input = Buffer.from(frame([keyed("saved"), keyed("saved"), keyed("conflict")]));
  const oracle = run(true, input);
  assert.equal(oracle.status, 0);
  const responses = JSON.parse(oracle.stdout) as { result?: unknown; error?: { code: number } }[];
  assert.notEqual(responses[0]?.result, undefined);
  assert.deepEqual(responses[0], responses[1]);
  assert.equal(responses[2]?.error?.code, -32000);
  assert.ok(oracle.delta.some(([name]) => name === "work/saved"));
  assert.ok(!oracle.delta.some(([name]) => name === "work/conflict"));
  assert.deepEqual(run(false, input), {
    status: 0,
    stderr: "",
    stdout: '{"status":"defer"}\n',
    removed: [],
    delta: [],
  });
});

void test("surface defers before an indexed query or notification can write", () => {
  const surface = request("surface", ["--phases", "3"], "query");
  const notice = { jsonrpc: "2.0", method: "query", params: surface.params };
  const late = request("severity", ["--now=bad"], "query");
  const keyed = request("surface", ["--idempotency-key=review"], "query");
  const severity = request("severity", [], "query");
  const lines = [
    [surface, late],
    [keyed],
    [keyed, severity],
    [severity, keyed],
    [severity, { ...notice, params: keyed.params }],
    [notice, late],
    [request("severity", [], "query"), notice],
    notice,
    request("surface", [], "query"),
    request("surface"),
  ];
  const result = run(false, Buffer.from(lines.map((value) => frame(value)).join("")), "indexed");
  assert.deepEqual(result, {
    status: 0,
    stderr: "",
    stdout: '{"status":"defer"}\n'.repeat(lines.length),
    removed: [],
    delta: [],
  });
});
void test("blank snapshot outputs are rejected before dispatch", () => {
  const calls = [["--out", ""], ["--out= "]].map((out) =>
    request("snapshot", ["--from", "t3", "page.json", ...out]),
  );
  compare(Buffer.from(calls.map((call) => frame(call)).join("")));
});
