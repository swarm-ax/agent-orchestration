// End-to-end and unit tests for `orch hook stop` through src/native.ts.
// Covers fast exits, harness guards, all three output formats, external-only wait detection
// via S1 snapshot contract + waiting-external logic, fail-open behavior, counters, and privacy.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test, { type TestContext } from "node:test";

const NATIVE_ENTRY = join(import.meta.dirname, "..", "native.ts");

function assetsYaml(
  plansDir: string,
  snapshotCmd?: string[],
  extra: string[] = [],
  providerLines: string[] = ["  - id: claude-1", "    status: available"],
): string {
  return (
    [
      "preferences:",
      "  tick:",
      "    sources: local",
      "  fleet:",
      "    supervisor: 'on'",
      `    supervisor_plans_dirs: [${JSON.stringify(plansDir)}]`,
      ...(snapshotCmd
        ? ["  supervision:", `    snapshot_command: ${JSON.stringify(snapshotCmd)}`]
        : []),
      ...extra,
      "providers:",
      ...providerLines,
    ].join("\n") + "\n"
  );
}

function makeEnv(
  t: TestContext,
  opts: {
    snapshotCmd?: string[];
    assetsYaml?: string;
    plan?: string;
    planName?: string;
    threadId?: string | null;
    extraEnv?: Record<string, string | undefined>;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "ao-hook-stop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configDir = join(dir, ".config", "agent-orchestration");
  const plansDir = join(configDir, "plans");
  const stateDir = join(dir, "state");
  spawnSync("mkdir", ["-p", plansDir, stateDir]);

  writeFileSync(
    join(configDir, "assets.yaml"),
    opts.assetsYaml ?? assetsYaml(plansDir, opts.snapshotCmd),
    "utf8",
  );

  if (opts.plan !== undefined) {
    writeFileSync(join(plansDir, opts.planName ?? "p-one.md"), opts.plan, "utf8");
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, ".config"),
    XDG_STATE_HOME: stateDir,
    PATH: process.env.PATH,
  };
  delete env.AO_HOOK_STOP;
  delete env.AO_ASSETS;
  if (opts.threadId === null) delete env.T3CODE_THREAD_ID;
  else env.T3CODE_THREAD_ID = opts.threadId ?? "t-owner-1";
  if (opts.extraEnv) {
    for (const [k, v] of Object.entries(opts.extraEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  return { dir, configDir, plansDir, stateDir, env };
}

function writeStubSnapshot(dir: string, scriptBody: string): string[] {
  const path = join(dir, "stub-snapshot.mjs");
  writeFileSync(path, `#!/usr/bin/env node\n${scriptBody}\n`, "utf8");
  chmodSync(path, 0o755);
  return [process.execPath, path];
}

function contractJson(threadId: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: 1,
    source: { kind: "stub", version: "1", complete: true },
    takenAt: new Date().toISOString(),
    threads: [
      {
        id: threadId,
        status: "waiting",
        blockedOnWait: false,
        waitingForInput: false,
        updatedAt: new Date().toISOString(),
        pendingTasks: [{ id: "m-1", kind: "monitor", awaited: true }],
        children: [],
        ...overrides,
      },
    ],
  });
}

function runHook(env: NodeJS.ProcessEnv, input: string, args: string[] = []) {
  return spawnSync(process.execPath, [NATIVE_ENTRY, "hook", "stop", ...args], {
    input,
    encoding: "utf8",
    env,
    timeout: 15_000,
  });
}

const OWN_PLAN_READY = `# Plan one

## Current state

- Owner thread: t-owner-1

### Items

| ID | State | Needs owner | Threads | After |
| --- | --- | --- | --- | --- |
| I1 | in progress | no | t-owner-1 | |
| I2 | pending | no | | |
`;

const COORDINATOR_PLAN = `# Coordinator plan

## Current state

- Owner thread: t-coord

### Items

| ID | State | Needs owner | Threads | After |
| --- | --- | --- | --- | --- |
| C1 | in progress | no | t-lane-1 | |
| C2 | in progress | no | t-lane-1 | |
`;

void test("fast exit: AO_HOOK_STOP=off skips snapshot and prints {}", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ao-hook-stub-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const marker = join(tmp, "called");
  const cmd = writeStubSnapshot(
    tmp,
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "1");`,
  );
  const { env } = makeEnv(t, {
    snapshotCmd: cmd,
    plan: OWN_PLAN_READY,
    extraEnv: { AO_HOOK_STOP: "off" },
  });
  const res = runHook(env, JSON.stringify({ stop_hook_active: false }));
  assert.equal(res.status, 0);
  assert.equal(res.stdout, "{}\n");
  assert.throws(() => readFileSync(marker, "utf8"));
});

void test("fast exit: missing or empty T3CODE_THREAD_ID prints {}", (t) => {
  const { env } = makeEnv(t, { plan: OWN_PLAN_READY, threadId: null });
  const res = runHook(env, JSON.stringify({ stop_hook_active: false }));
  assert.equal(res.status, 0);
  assert.equal(res.stdout, "{}\n");

  const { env: env2 } = makeEnv(t, { plan: OWN_PLAN_READY, threadId: "   " });
  const res2 = runHook(env2, JSON.stringify({ stop_hook_active: false }));
  assert.equal(res2.status, 0);
  assert.equal(res2.stdout, "{}\n");
});

void test("fast exit: continuation guard true for Claude/Codex and Antigravity", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ao-hook-stub-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const marker = join(tmp, "called");
  const cmd = writeStubSnapshot(
    tmp,
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "1");`,
  );
  const { env } = makeEnv(t, { snapshotCmd: cmd, plan: OWN_PLAN_READY });

  for (const payload of [
    { stop_hook_active: true },
    { continuationActive: true },
    { stop_hook_active: false, terminationReason: "error" },
    { stop_hook_active: false, terminationReason: "cancelled" },
    { stop_hook_active: false, terminationReason: "interrupted" },
    { continuationActive: false, fullyIdle: false },
  ]) {
    const res = runHook(env, JSON.stringify(payload));
    assert.equal(res.status, 0);
    assert.equal(res.stdout, "{}\n", JSON.stringify(payload));
  }
  assert.throws(() => readFileSync(marker, "utf8"));
});

void test("fast exit: snapshot_command not configured prints {}", (t) => {
  const { env } = makeEnv(t, { plan: OWN_PLAN_READY });
  const res = runHook(env, JSON.stringify({ stop_hook_active: false }));
  assert.equal(res.status, 0);
  assert.equal(res.stdout, "{}\n");
});

void test("fail-open: empty, invalid JSON, and huge stdin always exit 0 with {}", (t) => {
  const { env } = makeEnv(t, { plan: OWN_PLAN_READY });
  for (const input of ["", "not json", "[]", "x".repeat(300_000)]) {
    const res = runHook(env, input);
    assert.equal(res.status, 0);
    assert.equal(res.stdout, "{}\n");
  }
});

void test("emits block for Claude/Codex and continue for Antigravity with own-plan ready item", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ao-hook-stub-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const cmd = writeStubSnapshot(
    tmp,
    `process.stdout.write(${JSON.stringify(contractJson("t-owner-1"))});`,
  );
  const { env } = makeEnv(t, { snapshotCmd: cmd, plan: OWN_PLAN_READY });

  // Claude Code shape (stop_hook_active)
  const claude = runHook(
    env,
    JSON.stringify({
      stop_hook_active: false,
      transcript_path: "/secret/path",
      last_assistant_message: "PRIVATE_TEXT",
    }),
  );
  assert.equal(claude.status, 0);
  const cJson = JSON.parse(claude.stdout) as { decision: string; reason: string };
  assert.equal(cJson.decision, "block");
  assert.equal(cJson.reason, "Ready work remains: I2. Continue with it before waiting.");

  // Codex override
  const codex = runHook(env, JSON.stringify({ stop_hook_active: false }), ["--harness", "codex"]);
  assert.equal(codex.status, 0);
  assert.deepEqual(JSON.parse(codex.stdout), {
    decision: "block",
    reason: "Ready work remains: I2. Continue with it before waiting.",
  });

  // Antigravity shape (continuationActive)
  const agy = runHook(
    env,
    JSON.stringify({ continuationActive: false, fullyIdle: true, extra_unknown_key: 123 }),
  );
  assert.equal(agy.status, 0);
  assert.deepEqual(JSON.parse(agy.stdout), {
    decision: "continue",
    reason: "Ready work remains: I2. Continue with it before waiting.",
  });
});

void test("emits continuation for coordinator-linked thread with external-only wait", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ao-hook-stub-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const cmd = writeStubSnapshot(
    tmp,
    `process.stdout.write(${JSON.stringify(contractJson("t-lane-1"))});`,
  );
  const noReady = makeEnv(t, { snapshotCmd: cmd, plan: COORDINATOR_PLAN, threadId: "t-lane-1" });
  const r0 = runHook(noReady.env, JSON.stringify({ stop_hook_active: false }));
  assert.equal(r0.status, 0);
  assert.equal(r0.stdout, "{}\n", "in-progress linked rows alone must not block");

  const withBlocked = `${COORDINATOR_PLAN}| BLOCKED | pending | no | | C1 |\n`;
  const blocked = makeEnv(t, { snapshotCmd: cmd, plan: withBlocked, threadId: "t-lane-1" });
  assert.equal(runHook(blocked.env, JSON.stringify({ stop_hook_active: false })).stdout, "{}\n");

  const withReady = `${COORDINATOR_PLAN}| P_THREADED | pending | no | t-other | |\n| READY | pending | no | | |\n`;
  const ready = makeEnv(t, { snapshotCmd: cmd, plan: withReady, threadId: "t-lane-1" });
  const r1 = runHook(ready.env, JSON.stringify({ stop_hook_active: false }));
  assert.equal(r1.status, 0);
  assert.deepEqual(JSON.parse(r1.stdout), {
    decision: "block",
    reason: "Ready work remains: READY. Continue with it before waiting.",
  });

  writeFileSync(
    join(ready.configDir, "assets.yaml"),
    assetsYaml(ready.plansDir, cmd, ["followups:", "  - kind: resume", "    ref: READY"]),
    "utf8",
  );
  assert.equal(runHook(ready.env, JSON.stringify({ stop_hook_active: false })).stdout, "{}\n");
});

void test("active child subagent or running child row suppresses continuation", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ao-hook-stub-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const cmdSubagent = writeStubSnapshot(
    tmp,
    `process.stdout.write(${JSON.stringify(contractJson("t-owner-1", { pendingTasks: [{ id: "s-1", kind: "subagent", awaited: true }] }))});`,
  );
  const env1 = makeEnv(t, { snapshotCmd: cmdSubagent, plan: OWN_PLAN_READY }).env;
  const r1 = runHook(env1, JSON.stringify({ stop_hook_active: false }));
  assert.equal(r1.status, 0);
  assert.equal(r1.stdout, "{}\n");

  const cmdChild = writeStubSnapshot(
    tmp,
    `process.stdout.write(${JSON.stringify(contractJson("t-owner-1", { children: [{ id: "c-1", status: "running" }] }))});`,
  );
  const env2 = makeEnv(t, { snapshotCmd: cmdChild, plan: OWN_PLAN_READY }).env;
  const r2 = runHook(env2, JSON.stringify({ stop_hook_active: false }));
  assert.equal(r2.status, 0);
  assert.equal(r2.stdout, "{}\n");
});

void test("no available provider suppresses continuation", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ao-hook-stub-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const cmd = writeStubSnapshot(
    tmp,
    `process.stdout.write(${JSON.stringify(contractJson("t-owner-1"))});`,
  );
  const { configDir, plansDir, env } = makeEnv(t, { snapshotCmd: cmd, plan: OWN_PLAN_READY });
  writeFileSync(
    join(configDir, "assets.yaml"),
    assetsYaml(
      plansDir,
      cmd,
      [],
      ["  - id: claude-1", "    status: exhausted", "    exhausted_until: '2099-01-01T00:00:00Z'"],
    ),
    "utf8",
  );
  const res = runHook(env, JSON.stringify({ stop_hook_active: false }));
  assert.equal(res.status, 0);
  assert.equal(res.stdout, "{}\n");
});

void test("pending resume followup suppresses continuation", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ao-hook-stub-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const cmd = writeStubSnapshot(
    tmp,
    `process.stdout.write(${JSON.stringify(contractJson("t-owner-1"))});`,
  );
  const { configDir, plansDir, env } = makeEnv(t, { snapshotCmd: cmd, plan: OWN_PLAN_READY });
  writeFileSync(
    join(configDir, "assets.yaml"),
    assetsYaml(plansDir, cmd, ["followups:", "  - kind: resume", "    ref: t-owner-1"]),
    "utf8",
  );
  const res = runHook(env, JSON.stringify({ stop_hook_active: false }));
  assert.equal(res.status, 0);
  assert.equal(res.stdout, "{}\n");
});

void test("snapshot failures return {} and increment snapshot_failures counter, and --status prints only integers/ISO", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ao-hook-stub-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const cmdFail = writeStubSnapshot(tmp, `process.stdout.write("not-json");`);
  const { configDir, env } = makeEnv(t, { snapshotCmd: cmdFail, plan: OWN_PLAN_READY });
  const res = runHook(env, JSON.stringify({ stop_hook_active: false }));
  assert.equal(res.status, 0);
  assert.equal(res.stdout, "{}\n");

  const cmdExit = writeStubSnapshot(tmp, `process.exit(2);`);
  writeFileSync(
    join(configDir, "assets.yaml"),
    assetsYaml(join(configDir, "plans"), cmdExit),
    "utf8",
  );
  const res2 = runHook(env, JSON.stringify({ stop_hook_active: false }));
  assert.equal(res2.status, 0);
  assert.equal(res2.stdout, "{}\n");

  const status = runHook(env, "", ["--status"]);
  assert.equal(status.status, 0);
  const lines = status.stdout.trim().split("\n");
  assert.equal(lines.length, 5);
  assert.equal(lines[0], "invocations: 2");
  assert.equal(lines[1], "fast_exits: 0");
  assert.equal(lines[2], "snapshot_failures: 2");
  assert.equal(lines[3], "continuations_emitted: 0");
  const lastLine = lines[4] ?? "";
  assert.ok(lastLine.startsWith("last_invocation_at: "));
  const stamp = lastLine.slice("last_invocation_at: ".length);
  assert.ok(Number.isFinite(Date.parse(stamp)), stamp);
  assert.equal(stamp.includes("T"), true, stamp);
});

void test("snapshot_command receives --thread <id> argument", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ao-hook-stub-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const argsFile = join(tmp, "args.json");
  const cmd = writeStubSnapshot(
    tmp,
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2))); process.stdout.write(${JSON.stringify(contractJson("t-owner-1"))});`,
  );
  const { env } = makeEnv(t, { snapshotCmd: cmd, plan: OWN_PLAN_READY, threadId: "t-owner-1" });
  const res = runHook(env, JSON.stringify({ stop_hook_active: false }));
  assert.equal(res.status, 0);
  assert.deepEqual(JSON.parse(readFileSync(argsFile, "utf8")), ["--thread", "t-owner-1"]);
});

void test("non-monitor or childThreadId tasks, blockedOnWait, waitingForInput, and non-terminal children stay quiet", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ao-hook-stub-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const cases: Record<string, unknown>[] = [
    { pendingTasks: [{ id: "m-1", kind: "agent", awaited: true }] },
    { pendingTasks: [{ id: "m-1", kind: "workflow", awaited: true }] },
    { pendingTasks: [{ id: "m-1", kind: "background-agent", awaited: true }] },
    { pendingTasks: [{ id: "m-1", kind: "delegate", awaited: true }] },
    { pendingTasks: [{ id: "m-1", kind: "command", awaited: true }] },
    { pendingTasks: [{ id: "m-1", awaited: true }] },
    { pendingTasks: [{ id: "m-1", kind: "monitor", childThreadId: "t-child", awaited: true }] },
    { blockedOnWait: true },
    { waitingForInput: true },
    { children: [{ id: "c-1", status: "starting" }] },
    { children: [{ id: "c-1", status: "active" }] },
  ];
  for (const [index, override] of cases.entries()) {
    const cmd = writeStubSnapshot(
      tmp,
      `process.stdout.write(${JSON.stringify(contractJson("t-owner-1", override))});`,
    );
    const { env } = makeEnv(t, { snapshotCmd: cmd, plan: OWN_PLAN_READY });
    const res = runHook(env, JSON.stringify({ stop_hook_active: false }));
    assert.equal(res.status, 0, `case ${index}`);
    assert.equal(res.stdout, "{}\n", `case ${index}: ${JSON.stringify(override)}`);
  }
  const cmdTerminal = writeStubSnapshot(
    tmp,
    `process.stdout.write(${JSON.stringify(contractJson("t-owner-1", { children: [{ id: "c-1", status: "completed" }] }))});`,
  );
  const { env: termEnv } = makeEnv(t, { snapshotCmd: cmdTerminal, plan: OWN_PLAN_READY });
  const termRes = runHook(termEnv, JSON.stringify({ stop_hook_active: false }));
  assert.equal(termRes.status, 0);
  assert.equal(
    (JSON.parse(termRes.stdout) as { decision: string }).decision,
    "block",
    "completed child should allow continuation",
  );
});

void test("fresh plans dir is unchanged (no .supervision.index.json written) on continuation and quiet runs", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ao-hook-stub-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const cmd = writeStubSnapshot(
    tmp,
    `process.stdout.write(${JSON.stringify(contractJson("t-owner-1"))});`,
  );
  const cont = makeEnv(t, { snapshotCmd: cmd, plan: OWN_PLAN_READY });
  const r1 = runHook(cont.env, JSON.stringify({ stop_hook_active: false }));
  assert.equal(r1.status, 0);
  assert.equal((JSON.parse(r1.stdout) as { decision: string }).decision, "block");
  assert.deepEqual(readdirSync(cont.plansDir), ["p-one.md"]);

  const quietPlan = OWN_PLAN_READY.replace("| I2 | pending | no | | |\n", "");
  const quiet = makeEnv(t, { snapshotCmd: cmd, plan: quietPlan });
  const r2 = runHook(quiet.env, JSON.stringify({ stop_hook_active: false }));
  assert.equal(r2.status, 0);
  assert.equal(r2.stdout, "{}\n");
  assert.deepEqual(readdirSync(quiet.plansDir), ["p-one.md"]);
});

void test("unsafe first ready item id suppresses continuation instead of emitting unsanitized text", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ao-hook-stub-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const cmd = writeStubSnapshot(
    tmp,
    `process.stdout.write(${JSON.stringify(contractJson("t-owner-1"))});`,
  );
  const longId = "I".repeat(65);
  const unsafePlan = `# Plan one

## Current state

- Owner thread: t-owner-1

### Items

| ID | State | Needs owner | Threads | After |
| --- | --- | --- | --- | --- |
| I1 | in progress | no | t-owner-1 | |
| ${longId} | pending | no | | |
| D1 | pending | no | | |
`;
  const { env } = makeEnv(t, { snapshotCmd: cmd, plan: unsafePlan });
  const res = runHook(env, JSON.stringify({ stop_hook_active: false }));
  assert.equal(res.status, 0);
  assert.equal(res.stdout, "{}\n");
});

void test("FIFO or /dev/zero symlink at counters path does not hang hook or --status", (t) => {
  const { stateDir, env } = makeEnv(t, { plan: OWN_PLAN_READY });
  const counterDir = join(stateDir, "agent-orchestration");
  const counterFile = join(counterDir, "hook-stop-counters.json");
  mkdirSync(counterDir, { recursive: true });
  const fifo = spawnSync("mkfifo", [counterFile]);
  assert.equal(fifo.status, 0);

  const statusFifo = runHook(env, "", ["--status"]);
  assert.equal(statusFifo.status, 0);
  assert.equal(statusFifo.stdout.startsWith("invocations: 0\n"), true);

  const hookFifo = runHook(env, JSON.stringify({ stop_hook_active: true }));
  assert.equal(hookFifo.status, 0);
  assert.equal(hookFifo.stdout, "{}\n");

  rmSync(counterFile, { force: true });
  symlinkSync("/dev/zero", counterFile);
  const statusZero = runHook(env, "", ["--status"]);
  assert.equal(statusZero.status, 0);
  assert.equal(statusZero.stdout.startsWith("invocations: 0\n"), true);

  const hookZero = runHook(env, JSON.stringify({ stop_hook_active: true }));
  assert.equal(hookZero.status, 0);
  assert.equal(hookZero.stdout, "{}\n");
});

void test("hanging snapshot times out fail-open and records snapshot_failures", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ao-hook-stub-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const cmd = writeStubSnapshot(tmp, `setTimeout(() => {}, 30_000);`);
  const { env } = makeEnv(t, { snapshotCmd: cmd, plan: OWN_PLAN_READY });
  const res = runHook(env, JSON.stringify({ stop_hook_active: false }));
  assert.equal(res.status, 0);
  assert.equal(res.stdout, "{}\n");
  const status = runHook(env, "", ["--status"]);
  assert.equal(status.status, 0);
  assert.equal(status.stdout.includes("snapshot_failures: 1\n"), true, status.stdout);
});

void test("assets.yaml FIFO or /dev/zero symlink fails open without hanging; regular symlink still loads", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ao-hook-stub-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const cmd = writeStubSnapshot(
    tmp,
    `process.stdout.write(${JSON.stringify(contractJson("t-owner-1"))});`,
  );
  const { configDir, env } = makeEnv(t, { snapshotCmd: cmd, plan: OWN_PLAN_READY });
  const assetsFile = join(configDir, "assets.yaml");
  const savedAssets = readFileSync(assetsFile, "utf8");
  const dotfileTarget = join(tmp, "dotfiles-assets.yaml");
  writeFileSync(dotfileTarget, savedAssets, "utf8");

  rmSync(assetsFile, { force: true });
  symlinkSync(dotfileTarget, assetsFile);
  const linked = runHook(env, JSON.stringify({ stop_hook_active: false }));
  assert.equal(linked.status, 0);
  assert.deepEqual(JSON.parse(linked.stdout), {
    decision: "block",
    reason: "Ready work remains: I2. Continue with it before waiting.",
  });

  rmSync(assetsFile, { force: true });
  assert.equal(spawnSync("mkfifo", [assetsFile]).status, 0);
  const fifo = spawnSync(process.execPath, [NATIVE_ENTRY, "hook", "stop"], {
    input: "{}",
    encoding: "utf8",
    env,
    timeout: 5000,
  });
  assert.equal(fifo.status, 0, String(fifo.error ?? fifo.stderr));
  assert.equal(fifo.stdout, "{}\n");

  rmSync(assetsFile, { force: true });
  symlinkSync("/dev/zero", assetsFile);
  const zero = spawnSync(process.execPath, [NATIVE_ENTRY, "hook", "stop"], {
    input: "{}",
    encoding: "utf8",
    env,
    timeout: 5000,
  });
  assert.equal(zero.status, 0, String(zero.error ?? zero.stderr));
  assert.equal(zero.stdout, "{}\n");
});
