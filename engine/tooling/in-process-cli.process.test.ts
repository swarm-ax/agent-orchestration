import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";

import { ledgerLines, withLedgerSnapshot } from "../src/commands/ledger/reader.ts";
import { CLI_ENTRY, runCliInProcess, runPortedInProcess, runsInProcess } from "./in-process-cli.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "./process-timeout.fixture.ts";

const killSwitch = [process.env.TEST_CLI_SUBPROCESS, process.env.AO_CLI_SUBPROCESS].includes("1");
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
  const ran = { role: "implementer", provider: "claude", model: "m" };
  const row = { event: "select", ref: note, ...ran, ts: "2026-12-25T09:00:00+00:00" };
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
const FLOOD = 17 * 1024 * 1024;
const CLASSIFY = [
  "classify",
  ...["--size", "--uncertainty", "--deps", "--consequences"].flatMap((flag) => [flag, "0"]),
  ...["--verification", "--coordination"].flatMap((flag) => [flag, "0"]),
];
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

void test("consecutive in-process calls match a cold CLI process byte for byte", async (t) => {
  // capability: these cases require in-process execution
  if (killSwitch) return t.skip("the kill switch keeps every call in a subprocess");
  const before = { env: { ...process.env }, cwd: process.cwd(), exit: process.exitCode };
  for (const [label, args, cwd, env] of CASES) {
    assert.equal(runsInProcess(args, { env }), true, label);
    const warm = await runCliInProcess(args, { cwd, env });
    assert.deepEqual(warm, cold(args, cwd, env), label);
  }
  const seen = await runCliInProcess(HISTORY, { cwd: two, env: environment() });
  assert.match(seen.stdout, /item-two/u);
  assert.deepEqual({ ...process.env }, before.env);
  assert.equal(process.cwd(), before.cwd);
  assert.equal(process.exitCode, before.exit);
});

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
  const args = ["select", "--catalog", "catalog.yaml"];
  const warm = await runPortedInProcess(args, call);
  const killed = await runPortedInProcess(args, {
    cwd: one,
    env: environment({ TEST_CLI_SUBPROCESS: "1" }),
  });
  assert.deepEqual(warm, { status: undefined, stdout: "", stderr: "" });
  assert.deepEqual(killed, warm);
});

void test("a call leaves no write mark, ledger snapshot or taken stdin behind", async (t) => {
  // capability: these cases require in-process execution
  if (killSwitch) return t.skip("the kill switch keeps every call in a subprocess");
  const { markWrite, writeTarget } = await import("../src/slice-router/wrote.ts");
  const { resetStdinHandover, stdinTaken } = await import("../src/stdin-handover.ts");
  const ledger = join(two, "ledger.jsonl");
  markWrite(ledger);
  const unbundled = environment({ AO_TEST_CLI_ENTRY: "" });
  await runCliInProcess(HISTORY, { cwd: one, env: unbundled });
  assert.equal(writeTarget(), undefined);

  await withLedgerSnapshot(ledger, [], async () => {
    await runCliInProcess(HISTORY, { cwd: one, env: unbundled });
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
});

function shim(name: string, script: string) {
  const dir = join(TEMP, name);
  mkdirSync(dir);
  const counter = join(dir, "count");
  writeFileSync(join(dir, "python3"), `#!/bin/sh\necho x >> '${counter}'\n${script}\n`, {
    mode: 0o755,
  });
  return {
    path: `${dir}:${process.env.PATH ?? ""}`,
    runs: () => (existsSync(counter) ? readFileSync(counter, "utf8") : ""),
    reset: () => rmSync(counter, { force: true }),
  };
}

function hostBecomes(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) if (env[key] === undefined) delete process.env[key];
  for (const [key, value] of Object.entries(env)) if (value !== undefined) process.env[key] = value;
}

async function appears(path: string): Promise<void> {
  for (let turn = 0; turn < 1500 && !existsSync(path); turn += 1)
    await new Promise((wake) => setTimeout(wake, 20));
  assert.ok(existsSync(path), `${path} never appeared`);
}

void test("calls that name no env or cwd never see those of the running call", async (t) => {
  // capability: these cases require in-process execution
  if (killSwitch) return t.skip("the kill switch keeps every call in a subprocess");
  const before = { env: { ...process.env }, cwd: process.cwd() };
  const begun = join(TEMP, "slow-begun");
  const release = join(TEMP, "slow-release");
  const slow = shim(
    "slow",
    `: > '${begun}'
i=0
while [ ! -e '${release}' ] && [ $i -lt 300 ]; do sleep 0.05; i=$((i+1)); done
echo slow`,
  );
  const custom = environment({ AO_ENGINE: "python", PATH: slow.path });
  try {
    hostBecomes(environment());
    process.chdir(two);
    const host = { env: { ...process.env }, cwd: process.cwd() };
    const expected = cold(HISTORY, host.cwd, host.env);
    assert.match(expected.stdout, /item-two/u);

    const running = runCliInProcess(HISTORY, { cwd: one, env: custom });
    await appears(begun);
    const fallback = runCliInProcess(HISTORY, { input: "" });
    const queued = runCliInProcess(HISTORY);
    const sameObject = runCliInProcess(HISTORY, { env: process.env });
    const ported = runPortedInProcess(CLASSIFY, {});
    const decided = cold(CLASSIFY, host.cwd, host.env);
    writeFileSync(release, "");

    assert.deepEqual(await running, { status: 0, stdout: "slow\n", stderr: "" });
    assert.deepEqual(await fallback, cold(HISTORY, host.cwd, host.env, ""));
    assert.deepEqual(await queued, expected);
    assert.deepEqual(await sameObject, expected);
    assert.equal(decided.status, 0);
    assert.deepEqual(await ported, decided);
    assert.deepEqual({ ...process.env }, host.env);
    assert.equal(process.cwd(), host.cwd);
  } finally {
    hostBecomes(before.env);
    process.chdir(before.cwd);
  }
});

void test("Python output past the capture buffer never runs the call again", async (t) => {
  // capability: these cases require in-process execution
  if (killSwitch) return t.skip("the kill switch keeps every call in a subprocess");
  const flood = shim("flood", `head -c ${FLOOD} /dev/zero | tr '\\0' a`);
  const done = await runCliInProcess(HISTORY, {
    cwd: one,
    env: environment({ AO_ENGINE: "python", PATH: flood.path }),
  });
  assert.equal(flood.runs(), "x\n");
  assert.equal(done.status, 0);
  assert.ok(done.stdout === "a".repeat(FLOOD), `stdout length ${done.stdout.length}`);

  const hybrid = (tag: string) =>
    environment({
      AO_ENGINE: "hybrid",
      PATH: flood.path,
      XDG_STATE_HOME: join(TEMP, `flood-${tag}`),
    });
  flood.reset();
  const reference = spawnSync(process.execPath, [CLI_ENTRY, ...CLASSIFY], {
    cwd: one,
    env: hybrid("cold"),
    encoding: "utf8",
    maxBuffer: 4 * FLOOD,
  });
  const coldRuns = flood.runs();
  assert.notEqual(coldRuns, "");
  flood.reset();
  const warm = await runCliInProcess(CLASSIFY, { cwd: one, env: hybrid("warm") });
  assert.equal(flood.runs(), coldRuns);
  assert.equal(warm.status, reference.status);
  assert.ok(warm.stdout === reference.stdout, `stdout length ${warm.stdout.length}`);
});

void test("a missing python3 matches a cold CLI process", async () => {
  const env = environment({ AO_ENGINE: "python", PATH: join(TEMP, "no-python") });
  const warm = await runCliInProcess(HISTORY, { cwd: one, env });
  assert.deepEqual(warm, cold(HISTORY, one, env));
  assert.equal(warm.status, 1);
  assert.match(warm.stderr, /spawn python3 ENOENT/u);
});

void test("a cwd that cannot be entered gives what spawnSync gives", async () => {
  const before = { env: { ...process.env }, cwd: process.cwd() };
  const env = environment();
  const killed = environment({ TEST_CLI_SUBPROCESS: "1" });
  for (const cwd of [join(TEMP, "missing"), join(one, "ledger.jsonl")]) {
    const expected = cold(HISTORY, cwd, env);
    assert.equal(expected.status, null);
    assert.deepEqual(await runCliInProcess(HISTORY, { cwd, env }), expected);
    assert.deepEqual(await runCliInProcess(HISTORY, { cwd, env: killed }), expected);
    const ported = await runPortedInProcess(HISTORY, { cwd, env });
    assert.equal(ported.status, null);
    assert.deepEqual(ported, await runPortedInProcess(HISTORY, { cwd, env: killed }));
  }
  assert.deepEqual({ ...process.env }, before.env);
  assert.equal(process.cwd(), before.cwd);
});

void test("a ported subprocess killed by a signal is not a deferral", async () => {
  const preload = join(TEMP, "killed.mjs");
  writeFileSync(preload, 'process.kill(process.pid, "SIGKILL");\n');
  const NODE_OPTIONS = `--import=${pathToFileURL(preload).href}`;
  const env = environment({ TEST_CLI_SUBPROCESS: "1", NODE_OPTIONS });
  const done = await runPortedInProcess(HISTORY, { cwd: one, env });
  assert.deepEqual(done, { status: null, stdout: "", stderr: "" });
});

void test(
  "a timeout ends a call after one Python run, in process and in a subprocess",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  async () => {
    const sleeper = shim("sleeper", "exec sleep 120");
    for (const kill of ["0", "1"]) {
      const env = environment({
        AO_ENGINE: "python",
        PATH: sleeper.path,
        TEST_CLI_SUBPROCESS: kill,
      });
      sleeper.reset();
      const done = await runCliInProcess(HISTORY, { cwd: one, env, timeout: 8000 }); // timeout-contract: expect one Python run before expiration
      assert.equal(done.status, null, kill);
      assert.equal(sleeper.runs(), "x\n", kill);

      sleeper.reset();
      const early = await runCliInProcess(HISTORY, { cwd: one, env, timeout: 200 }); // timeout-contract: exercise expiration in the bundled CLI
      assert.equal(early.status, null, kill);
      assert.ok(["", "x\n"].includes(sleeper.runs()), sleeper.runs());
    }

    const quick = shim("quick", "sleep 1\necho done");
    const env = environment({ AO_ENGINE: "python", PATH: quick.path });
    const unlimited = await runCliInProcess(HISTORY, { cwd: one, env, timeout: 0 });
    assert.deepEqual(unlimited, { status: 0, stdout: "done\n", stderr: "" });
    for (const timeout of [-1, 100.5]) {
      const refused = { code: "ERR_OUT_OF_RANGE" };
      assert.throws(() => spawnSync(process.execPath, ["-e", ""], { timeout }), refused);
      await assert.rejects(runCliInProcess(HISTORY, { cwd: one, env, timeout }), refused);
    }
  },
);

void test("a hybrid comparison that ignores SIGTERM is killed at the timeout", async () => {
  const stubborn = shim("stubborn", `trap '' TERM\nsleep 5\necho > '${join(TEMP, "outlived")}'`);
  const env = environment({ AO_ENGINE: "hybrid", PATH: stubborn.path });
  for (const timeout of [350, 2000]) {
    stubborn.reset();
    const done = await runCliInProcess(CLASSIFY, { cwd: one, env, timeout });
    assert.deepEqual(done, { status: null, stdout: "", stderr: "" });
    assert.equal(existsSync(join(TEMP, "outlived")), false);
    if (timeout === 350) assert.ok(["", "x\n"].includes(stubborn.runs()), stubborn.runs());
    else assert.equal(stubborn.runs(), "x\n");
  }
});

void test("a timeout past the timer range is left to spawnSync", async () => {
  const env = environment();
  assert.equal(runsInProcess(CLASSIFY, { env, timeout: 2 ** 31 - 1 }), !killSwitch);
  for (const timeout of [2 ** 31, Number.MAX_SAFE_INTEGER + 1])
    assert.equal(runsInProcess(CLASSIFY, { env, timeout }), false);
  const wide = await runCliInProcess(CLASSIFY, { cwd: one, env, timeout: 2 ** 31 });
  assert.deepEqual(wide, cold(CLASSIFY, one, env));
  const timeout = Number.MAX_SAFE_INTEGER + 1;
  const refused = { code: "ERR_OUT_OF_RANGE" };
  assert.throws(() => spawnSync(process.execPath, ["-e", ""], { timeout }), refused);
  await assert.rejects(runCliInProcess(CLASSIFY, { cwd: one, env, timeout }), refused);
});

const MARKS: readonly (readonly [string, string])[] = [
  [
    "const runNodePorted = ",
    "const runNodePorted = (...input) => (process.stderr.write(`bundle-mark ${process.pid}\\n`), unmarked(...input));\nconst unmarked = ",
  ],
  [
    "function resetLedgerSnapshot() {",
    'function resetLedgerSnapshot() {\n(globalThis.aoResets ??= new Set()).add("ledger");',
  ],
  [
    "function resetStdinHandover() {",
    'function resetStdinHandover() {\n(globalThis.aoResets ??= new Set()).add("stdin");',
  ],
];

void test("a bundled entry runs its own in-process bundle, or a subprocess without one", async (t) => {
  // capability: these cases require in-process execution
  if (killSwitch) return t.skip("the kill switch keeps every call in a subprocess");
  const { buildTestCliBundle, hasCheckoutPath } = await import("./test-cli-bundle.ts");
  const built = await buildTestCliBundle();
  const copy = mkdtempSync(join(dirname(built.outDir), "ao-test-cli-copy-"));
  const before = { ...process.env };
  try {
    assert.ok(built.files.includes("in-process.mjs"), built.files.join(" "));
    cpSync(built.outDir, copy, { recursive: true });
    const marked = new Set<string>();
    for (const file of built.files) {
      let code = readFileSync(join(copy, file), "utf8");
      assert.equal(hasCheckoutPath(code, dirname(import.meta.dirname)), false, file);
      for (const [from, to] of MARKS) {
        if (!code.includes(from)) continue;
        marked.add(from);
        code = code.replace(from, () => to);
      }
      writeFileSync(join(copy, file), code);
    }
    assert.equal(marked.size, MARKS.length);

    const env = environment({ TEST_CLI_ENTRY: join(copy, "cli.mjs") });
    const inProcess = `bundle-mark ${process.pid}\n`;
    assert.equal(runsInProcess(HISTORY, { env }), true);
    const warm = await runCliInProcess(HISTORY, { cwd: one, env });
    assert.equal(warm.stderr, inProcess);
    const resets = (globalThis as { aoResets?: ReadonlySet<string> }).aoResets;
    assert.deepEqual([...(resets ?? [])].toSorted(), ["ledger", "stdin"]);
    assert.equal((await runPortedInProcess(HISTORY, { cwd: one, env })).stderr, inProcess);

    hostBecomes({
      ...before,
      TEST_CLI_ENTRY: join(copy, "cli.mjs"),
      AO_TEST_CLI_ENTRY: undefined,
    });
    const inherited = await runCliInProcess(HISTORY, { cwd: one, env: environment() });
    assert.equal(inherited.stderr, inProcess);
    const source = environment({ AO_TEST_CLI_ENTRY: "" });
    assert.equal(runsInProcess(HISTORY, { env: source }), true);
    assert.equal((await runCliInProcess(HISTORY, { cwd: one, env: source })).stderr, "");
    hostBecomes(before);

    rmSync(join(copy, "in-process.mjs"));
    assert.equal(runsInProcess(HISTORY, { env }), false);
    const outside = await runCliInProcess(HISTORY, { cwd: one, env });
    assert.match(outside.stderr, /^bundle-mark \d+\n$/u);
    assert.notEqual(outside.stderr, inProcess);
    assert.equal(outside.stdout, warm.stdout);
  } finally {
    hostBecomes(before);
    rmSync(copy, { recursive: true, force: true });
    rmSync(built.outDir, { recursive: true, force: true });
  }
});

void test(
  "resetting stdin leaves the descriptor that reused the fed duplicate open",
  { skip: process.platform !== "linux" && "stdin is reopened only on Linux" },
  () => {
    const handover = new URL("../src/stdin-handover.ts", import.meta.url).href;
    const file = join(TEMP, "reused.txt");
    writeFileSync(file, "still open");
    const script = `import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import * as h from ${JSON.stringify(handover)};
const free = openSync(process.argv[1], "r");
closeSync(free);
const held = h.readStdin(0);
const child = spawn("cat", [], { stdio: ["pipe", "ignore", "inherit"] });
h.feedStdin(child);
await new Promise((done) => child.once("close", done));
const reused = openSync(process.argv[1], "r");
h.resetStdinHandover();
console.log(String(held), h.stdinTaken(), reused === free, readFileSync(reused, "utf8"));`;
    const done = spawnSync(
      "/bin/sh",
      [
        "-c",
        'printf abc | "$0" --input-type=module --eval "$1" "$2"',
        process.execPath,
        script,
        file,
      ],
      { encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
    );
    assert.equal(done.stdout, "undefined false true still open\n", done.stderr);
  },
);
