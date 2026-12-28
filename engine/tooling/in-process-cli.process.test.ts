import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { ledgerLines, withLedgerSnapshot } from "../src/commands/ledger/reader.ts";
import { CLI_ENTRY, runCliInProcess, runPortedInProcess, runsInProcess } from "./in-process-cli.ts";

const killSwitch = [process.env.TEST_CLI_SUBPROCESS, process.env.AO_CLI_SUBPROCESS].includes("1");
const inProcessOnly = { skip: killSwitch && "the kill switch keeps every call in a subprocess" };
const TEMP = mkdtempSync(join(tmpdir(), "ao-in-process-"));
after(() => rmSync(TEMP, { recursive: true, force: true }));

const ASSETS = `version: 1
updated: 2026-12-25T00:00:00+00:00
providers:
  - id: claude
    status: ok
    probe: { kind: claude }
    models: [claude-opus-5-5]
  - id: codex
    status: ok
    probe: { kind: codex }
    models: [gpt-6-2-sol]
`;
writeFileSync(join(TEMP, "assets.yaml"), ASSETS);

function box(name: string, note: string): string {
  const dir = join(TEMP, name);
  mkdirSync(dir);
  const row = { event: "usage", ref: note, ts: "2026-12-25T09:00:00+00:00" };
  writeFileSync(join(dir, "ledger.jsonl"), `${JSON.stringify(row)}\n`);
  return dir;
}

function environment(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: TEMP,
    XDG_STATE_HOME: join(TEMP, "state"),
    XDG_CONFIG_HOME: join(TEMP, "config"),
    XDG_CACHE_HOME: join(TEMP, "cache"),
    AGENT_ORCHESTRATION_ASSETS: join(TEMP, "assets.yaml"),
    AO_ENGINE: "ts",
    T3CODE_THREAD_ID: "t-in-process",
    ...extra,
  };
  for (const [key, value] of Object.entries(out)) if (value === undefined) delete out[key];
  return out;
}

const cold = (args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, input?: string) => {
  const done = spawnSync(process.execPath, [CLI_ENTRY, ...args], {
    cwd,
    env,
    input,
    encoding: "utf8",
  });
  return { status: done.status, stdout: done.stdout, stderr: done.stderr };
};

const SELECT = ["select", "--complexity", "standard", "--risk", "low"];
const AVAILABLE = ["--available", "claude:claude-opus-5-5"];
const HISTORY = ["history", "--ledger", "ledger.jsonl", "--last", "5"];
const one = box("one", "item-one");
const two = box("two", "item-two");

const CASES: readonly (readonly [string, readonly string[], string, NodeJS.ProcessEnv])[] = [
  ["handled", [...SELECT, ...AVAILABLE], one, environment()],
  ["argument error", ["select", "--bogus"], one, environment()],
  ["refusal", SELECT, one, environment()],
  ["python engine", [...SELECT, ...AVAILABLE], one, environment({ AO_ENGINE: "python" })],
  ["hybrid engine", [...SELECT, ...AVAILABLE], one, environment({ AO_ENGINE: "hybrid" })],
  ["followed command", ["review-round", "--ref", "PR-1"], one, environment()],
  ["first cwd", HISTORY, one, environment()],
  ["second cwd", HISTORY, two, environment()],
  ["first cwd again", HISTORY, one, environment()],
];

void test(
  "consecutive in-process calls match a cold CLI process byte for byte",
  inProcessOnly,
  async () => {
    const before = { env: { ...process.env }, cwd: process.cwd(), exit: process.exitCode };
    for (const [label, args, cwd, env] of CASES) {
      assert.equal(runsInProcess(args, { env }), true, label);
      const warm = await runCliInProcess(args, { cwd, env });
      assert.deepEqual(warm, cold(args, cwd, env), label);
    }
    assert.deepEqual({ ...process.env }, before.env);
    assert.equal(process.cwd(), before.cwd);
    assert.equal(process.exitCode, before.exit);
  },
);

void test("calls the in-process path cannot reproduce stay in a subprocess", async () => {
  const env = environment();
  const fallbacks: readonly (readonly [
    string,
    readonly string[],
    Parameters<typeof runsInProcess>[1],
  ])[] = [
    ["kill switch", HISTORY, { env: environment({ TEST_CLI_SUBPROCESS: "1" }) }],
    ["second kill switch", HISTORY, { env: environment({ AO_CLI_SUBPROCESS: "1" }) }],
    ["input", HISTORY, { env, input: "" }],
    ["other entry", HISTORY, { env, entry: join(TEMP, "assets.yaml") }],
    ["stdin path", ["probe", "--observed", "-"], { env }],
    ["help", ["--help"], { env }],
    ["daemon", ["daemon"], { env }],
    ["command help", ["select", "--help"], { env }],
    ["plan context", ["plan", "ready"], { env }],
    ["internal stream", HISTORY, { env: environment({ AO_INTERNAL_STREAM: "plan-catalog" }) }],
  ];
  for (const [label, args, call] of fallbacks)
    assert.equal(runsInProcess(args, call), false, label);
  for (const args of [["--help"], ["daemon"], ["select", "--help"]])
    assert.deepEqual(await runCliInProcess(args, { cwd: one, env }), cold(args, one, env));
  assert.deepEqual(
    await runCliInProcess(HISTORY, { cwd: one, env, input: "x" }),
    cold(HISTORY, one, env, "x"),
  );
});

void test("runPortedInProcess reports a deferral without running Python", async () => {
  const call = { cwd: one, env: environment() };
  const args = ["select", "--bogus"];
  const warm = await runPortedInProcess(args, call);
  const killed = await runPortedInProcess(args, {
    cwd: one,
    env: environment({ TEST_CLI_SUBPROCESS: "1" }),
  });
  assert.deepEqual(warm, { status: undefined, stdout: "", stderr: "" });
  assert.deepEqual(killed, warm);
});

void test(
  "a call leaves no write mark, ledger snapshot or taken stdin behind",
  inProcessOnly,
  async () => {
    const { markWrite, writeTarget } = await import("../src/slice-router/wrote.ts");
    const { resetStdinHandover, stdinTaken } = await import("../src/stdin-handover.ts");
    const ledger = join(two, "ledger.jsonl");
    markWrite(ledger);
    await runCliInProcess(HISTORY, { cwd: one, env: environment() });
    assert.equal(writeTarget(), undefined);

    await withLedgerSnapshot(ledger, [], async () => {
      await runCliInProcess(HISTORY, { cwd: one, env: environment() });
      assert.equal([...ledgerLines(ledger)].length, 1);
    });

    const handover = new URL("../src/stdin-handover.ts", import.meta.url).href;
    writeFileSync(join(TEMP, "stdin.txt"), "abc");
    const stdin = openSync(join(TEMP, "stdin.txt"), "r");
    const done = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `import * as h from ${JSON.stringify(handover)};
const first = String(h.readStdin(64));
const taken = h.stdinTaken();
h.resetStdinHandover();
console.log(first, taken, h.stdinTaken());`,
      ],
      { stdio: [stdin, "pipe", "pipe"], encoding: "utf8" },
    );
    closeSync(stdin);
    assert.equal(done.stdout, "abc true false\n", done.stderr);
    resetStdinHandover();
    assert.equal(stdinTaken(), false);
  },
);
