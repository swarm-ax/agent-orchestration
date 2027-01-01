// Round 3 regression tests for `orch hook stop`:
// - Verbatim docs wrapper script (rc-2, missing, spaces + double quote, mid-run rotation, off switch)
// - Same-slug plans across two dirs (never leak unrelated plan)
// - Multiple linked plans (check every linked plan, not only the first classifier row)
// - Dispatch receipts (`reserved` launch and unreadable receipt suppress readiness)
// - Concurrent counter updates (8 batches x 20 processes at <= 6 parallel, exact 20/20 per batch)

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test, { type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";

const NATIVE_ENTRY = join(import.meta.dirname, "..", "native.ts");
const DOCS_PATH = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "docs",
  "agents",
  "fleet-supervisor.md",
);

function makeFixture(
  t: TestContext,
  plansByDir: Record<string, Record<string, string>>,
  threadId: string,
  snapshotCmd?: string[],
) {
  const dir = mkdtempSync(join(tmpdir(), "ao-hook-r3-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configDir = join(dir, ".config", "agent-orchestration");
  const stateDir = join(dir, "state");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const plansDirs: string[] = [];
  for (const [sub, files] of Object.entries(plansByDir)) {
    const pDir = join(dir, sub);
    mkdirSync(pDir, { recursive: true });
    plansDirs.push(pDir);
    for (const [name, content] of Object.entries(files))
      writeFileSync(join(pDir, name), content, "utf8");
  }
  const snapBlock = snapshotCmd
    ? `  supervision:\n    snapshot_command: ${JSON.stringify(snapshotCmd)}\n`
    : "";
  writeFileSync(
    join(configDir, "assets.yaml"),
    [
      "preferences:",
      "  tick:",
      "    sources: local",
      "  fleet:",
      "    supervisor: 'on'",
      `    supervisor_plans_dirs: ${JSON.stringify(plansDirs)}`,
      `${snapBlock}providers:`,
      "  - id: claude-1",
      "    status: available",
      "",
    ].join("\n"),
    "utf8",
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, ".config"),
    XDG_STATE_HOME: stateDir,
    T3CODE_THREAD_ID: threadId,
  };
  delete env.AO_HOOK_STOP;
  delete env.AO_ASSETS;
  return { dir, stateDir, plansDirs, env };
}

function writeSnapshot(t: TestContext, threadId: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), "ao-hook-r3-snap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "snap.mjs");
  const payload = JSON.stringify({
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
      },
    ],
  });
  writeFileSync(
    path,
    `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(payload)});\n`,
    "utf8",
  );
  chmodSync(path, 0o755);
  return [process.execPath, path];
}

function runHook(env: NodeJS.ProcessEnv, input: string, args: string[] = []) {
  return spawnSync(process.execPath, [NATIVE_ENTRY, "hook", "stop", ...args], {
    input,
    encoding: "utf8",
    env,
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
}

function extractWrapper(doc: string): string {
  const start = doc.indexOf("```sh\n#!/bin/sh\n");
  assert.ok(start !== -1, "wrapper script fence missing in docs/agents/fleet-supervisor.md");
  const bodyStart = start + "```sh\n".length;
  const bodyEnd = doc.indexOf("\n```", bodyStart);
  assert.ok(bodyEnd !== -1, "closing fence missing for wrapper script");
  return doc.slice(bodyStart, bodyEnd) + "\n";
}

void test("verbatim docs wrapper fails open on rc-2, missing, spaces+double-quote, mid-run rotation, and AO_HOOK_STOP=off", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ao-hook-wrap-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const wrapper = join(tmp, "ao-hook-stop");
  writeFileSync(wrapper, extractWrapper(readFileSync(DOCS_PATH, "utf8")), { mode: 0o755 });

  // 1) binary that exits 2
  const rc2 = join(tmp, "old-orch");
  writeFileSync(rc2, "#!/bin/sh\necho usage: hook probe >&2\nexit 2\n", { mode: 0o755 });
  const r2 = spawnSync(wrapper, ["--harness", "claude"], {
    input: '{"stop_hook_active":false}',
    encoding: "utf8",
    env: { ...process.env, AO_HOOK_STOP_BIN: rc2 },
  });
  assert.equal(r2.status, 0);
  assert.equal(r2.stdout, "{}\n");

  // 2) missing binary
  const rMiss = spawnSync(wrapper, ["--harness", "claude"], {
    input: '{"stop_hook_active":false}',
    encoding: "utf8",
    env: { ...process.env, AO_HOOK_STOP_BIN: join(tmp, "absent") },
  });
  assert.equal(rMiss.status, 0);
  assert.equal(rMiss.stdout, "{}\n");

  // 3) path with spaces and a double quote
  const oddDir = join(tmp, "dir with spaces");
  mkdirSync(oddDir, { recursive: true });
  const oddBin = join(oddDir, 'with"quote');
  writeFileSync(
    oddBin,
    '#!/bin/sh\nif [ "${2:-}" = stop ] && [ "${3:-}" = --status ]; then echo invocations: 0; exit 0; fi\ncat >/dev/null\necho \'{"decision":"block","reason":"Ready work remains: I2. Continue with it before waiting."}\'\n',
    { mode: 0o755 },
  );
  const rOdd = spawnSync(wrapper, ["--harness", "claude"], {
    input: '{"stop_hook_active":false}',
    encoding: "utf8",
    env: { ...process.env, AO_HOOK_STOP_BIN: oddBin },
  });
  assert.equal(rOdd.status, 0);
  assert.deepEqual(JSON.parse(rOdd.stdout), {
    decision: "block",
    reason: "Ready work remains: I2. Continue with it before waiting.",
  });

  // 4) current symlink rotated between --status and hook stop
  const vNew = join(tmp, "v-new");
  const vOld = join(tmp, "v-old");
  mkdirSync(vNew);
  mkdirSync(vOld);
  const current = join(tmp, "current");
  symlinkSync(vNew, current);
  writeFileSync(join(vOld, "orch"), "#!/bin/sh\necho usage: hook probe >&2\nexit 2\n", {
    mode: 0o755,
  });
  writeFileSync(
    join(vNew, "orch"),
    `#!/bin/sh\nif [ "\${2:-}" = stop ] && [ "\${3:-}" = --status ]; then ln -sfn "${vOld}" "${current}.tmp" && mv -Tf "${current}.tmp" "${current}"; echo invocations: 0; exit 0; fi\necho '{"decision":"block","reason":"ok"}'\n`,
    { mode: 0o755 },
  );
  const rRot = spawnSync(wrapper, ["--harness", "claude"], {
    input: '{"stop_hook_active":false}',
    encoding: "utf8",
    env: { ...process.env, AO_HOOK_STOP_BIN: join(current, "orch") },
  });
  assert.equal(rRot.status, 0);
  assert.deepEqual(JSON.parse(rRot.stdout), { decision: "block", reason: "ok" });

  // 5) AO_HOOK_STOP=off
  const rOff = spawnSync(wrapper, ["--harness", "claude"], {
    input: '{"stop_hook_active":false}',
    encoding: "utf8",
    env: { ...process.env, AO_HOOK_STOP: "off", AO_HOOK_STOP_BIN: rc2 },
  });
  assert.equal(rOff.status, 0);
  assert.equal(rOff.stdout, "{}\n");

  // 6) non-JSON and non-finite JSON stdout fall back to {} rc 0
  const nonJson = join(tmp, "non-json-orch");
  for (const body of [
    "not-json",
    "{not-json}",
    "[]",
    '{"a":1}\n{"b":2}',
    '{"n":NaN}',
    '{"n":Infinity}',
  ]) {
    writeFileSync(
      nonJson,
      `#!/bin/sh\nif [ "\${2:-}" = stop ] && [ "\${3:-}" = --status ]; then echo invocations: 0; exit 0; fi\nprintf '%s\\n' ${JSON.stringify(body)}\n`,
      { mode: 0o755 },
    );
    const rBad = spawnSync(wrapper, ["--harness", "claude"], {
      input: '{"stop_hook_active":false}',
      encoding: "utf8",
      env: { ...process.env, AO_HOOK_STOP_BIN: nonJson },
    });
    assert.equal(rBad.status, 0, body);
    assert.equal(rBad.stdout, "{}\n", body);
  }
});

void test("verbatim docs wrapper handles ambiguous/padded AO_HOOK_STOP_TIMEOUT_S values fail-open", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ao-hook-wrap-pad-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const wrapper = join(tmp, "ao-hook-stop");
  writeFileSync(wrapper, extractWrapper(readFileSync(DOCS_PATH, "utf8")), { mode: 0o755 });
  const okBin = join(tmp, "ok-orch");
  writeFileSync(
    okBin,
    '#!/bin/sh\nif [ "${2:-}" = stop ] && [ "${3:-}" = --status ]; then echo invocations: 0; exit 0; fi\nprintf \'{"decision":"block","reason":"ok"}\\n\'\n',
    { mode: 0o755 },
  );
  for (const val of ["08", "09", "010", "0", "", "-1", "1e3", " 5"]) {
    const r = spawnSync(wrapper, ["--harness", "claude"], {
      input: '{"stop_hook_active":false}',
      encoding: "utf8",
      env: { ...process.env, AO_HOOK_STOP_BIN: okBin, AO_HOOK_STOP_TIMEOUT_S: val },
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(r.status, 0, `AO_HOOK_STOP_TIMEOUT_S=${JSON.stringify(val)}: ${r.stderr}`);
    assert.deepEqual(
      JSON.parse(r.stdout),
      { decision: "block", reason: "ok" },
      `AO_HOOK_STOP_TIMEOUT_S=${JSON.stringify(val)}`,
    );
  }

  // Background child keeping stdout open must not stall wrapper past the timeout
  const bgChild = join(tmp, "bg-child");
  writeFileSync(
    bgChild,
    '#!/bin/sh\nif [ "${2:-}" = stop ] && [ "${3:-}" = --status ]; then echo invocations: 0; exit 0; fi\nsleep 6 &\nprintf \'{"decision":"block","reason":"ok"}\\n\'\nexit 0\n',
    { mode: 0o755 },
  );
  const rBg = spawnSync(wrapper, ["--harness", "claude"], {
    input: '{"stop_hook_active":false}',
    encoding: "utf8",
    env: { ...process.env, AO_HOOK_STOP_BIN: bgChild, AO_HOOK_STOP_TIMEOUT_S: "2" },
    timeout: 4_000, // timeout-contract: require the wrapper to return before the background sleeper exits
  });
  assert.equal(rBg.status, 0, String(rBg.error ?? rBg.stderr));
  assert.deepEqual(JSON.parse(rBg.stdout), { decision: "block", reason: "ok" });
});

void test("verbatim docs wrapper bounds joint timeout on 12 s sleepers", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ao-hook-wrap-to-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const wrapper = join(tmp, "ao-hook-stop");
  writeFileSync(wrapper, extractWrapper(readFileSync(DOCS_PATH, "utf8")), { mode: 0o755 });

  // Sleep 12 s on hook stop with default 10 s joint limit
  const slowHook = join(tmp, "slow-hook");
  writeFileSync(
    slowHook,
    '#!/bin/sh\nif [ "${2:-}" = stop ] && [ "${3:-}" = --status ]; then echo invocations: 0; exit 0; fi\nexec sleep 12\n',
    { mode: 0o755 },
  );
  const r1 = spawnSync(wrapper, ["--harness", "claude"], {
    input: '{"stop_hook_active":false}',
    encoding: "utf8",
    env: { ...process.env, AO_HOOK_STOP_BIN: slowHook },
    timeout: 15_000, // timeout-contract: require the wrapper to exit before the unbounded fixture
  });
  assert.equal(r1.status, 0, String(r1.error ?? r1.stderr));
  assert.equal(r1.stdout, "{}\n");

  // Joint budget: 12 s in --status and hook stop under AO_HOOK_STOP_TIMEOUT_S=2
  const slowBoth = join(tmp, "slow-both");
  writeFileSync(slowBoth, "#!/bin/sh\nexec sleep 12\n", { mode: 0o755 });
  const r2 = spawnSync(wrapper, ["--harness", "claude"], {
    input: '{"stop_hook_active":false}',
    encoding: "utf8",
    env: { ...process.env, AO_HOOK_STOP_BIN: slowBoth, AO_HOOK_STOP_TIMEOUT_S: "2" },
    timeout: 8_000, // timeout-contract: require the wrapper to exit before the unbounded fixture
  });
  assert.equal(r2.status, 0, String(r2.error ?? r2.stderr));
  assert.equal(r2.stdout, "{}\n");
});

void test("docs registration generator handles wrapper path with space and quotes for all 3 harnesses", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ao-hook-reg-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const doc = readFileSync(DOCS_PATH, "utf8");
  const genStart = doc.indexOf("python3 -c 'import json,shlex,sys;");
  assert.ok(genStart !== -1, "generator command missing in docs");
  const genLine = doc.slice(genStart, doc.indexOf("\n```", genStart)).trim();
  const cmdTpl = genLine.slice(0, genLine.indexOf(' "$HOME/.local/bin/ao-hook-stop"'));

  const oddDir = join(tmp, 'dir with space and "quote"');
  mkdirSync(oddDir, { recursive: true });
  const wrapper = join(oddDir, "ao-hook-stop");
  writeFileSync(wrapper, extractWrapper(doc), { mode: 0o755 });
  const okBin = join(tmp, "ok-orch");
  writeFileSync(
    okBin,
    '#!/bin/sh\nif [ "${2:-}" = stop ] && [ "${3:-}" = --status ]; then echo invocations: 0; exit 0; fi\nprintf \'{"decision":"block","reason":"ok"}\\n\'\n',
    { mode: 0o755 },
  );

  for (const harness of ["claude", "codex", "antigravity"]) {
    const gen = spawnSync("sh", ["-c", `${cmdTpl} "$1" "$2"`, "_", wrapper, harness], {
      encoding: "utf8",
    });
    assert.equal(gen.status, 0, gen.stderr);
    const command = JSON.parse(gen.stdout) as string;
    const run = spawnSync("sh", ["-c", command], {
      input: '{"stop_hook_active":false}',
      encoding: "utf8",
      env: { ...process.env, AO_HOOK_STOP_BIN: okBin },
    });
    assert.equal(run.status, 0, `${harness}: ${run.stderr}`);
    assert.deepEqual(JSON.parse(run.stdout), { decision: "block", reason: "ok" });
  }
});

void test("same-slug plans in two dirs never leak unrelated ready item", (t) => {
  const snap = writeSnapshot(t, "t-lane-1");
  const unrelated = `# P\n\n## Current state\n\n- Owner thread: t-other\n\n### Items\n\n| ID | State | Needs owner | Threads | After |\n| --- | --- | --- | --- | --- |\n| UNRELATED | pending | no | | |\n`;
  const linked = `# P\n\n## Current state\n\n- Owner thread: t-coord\n\n### Items\n\n| ID | State | Needs owner | Threads | After |\n| --- | --- | --- | --- | --- |\n| C1 | in progress | no | t-lane-1 | |\n| C2 | in progress | no | t-lane-1 | |\n`;
  const { env } = makeFixture(
    t,
    { "dir-a": { "p-one.md": unrelated }, "dir-b": { "p-one.md": linked } },
    "t-lane-1",
    snap,
  );
  const res = runHook(env, JSON.stringify({ stop_hook_active: false }));
  assert.equal(res.status, 0);
  assert.equal(res.stdout, "{}\n");
});

void test("multiple owned plans check every plan and read per-dir dispatch receipts", (t) => {
  const snap = writeSnapshot(t, "t-owner-1");
  const reservedPlan = `# A\n\n## Current state\n\n- Owner thread: t-owner-1\n\n### Items\n\n| ID | State | Needs owner | Threads | After |\n| --- | --- | --- | --- | --- |\n| I1 | in progress | no | t-owner-1 | |\n| I2 | pending | no | | |\n`;
  const reserved = JSON.stringify({
    ["launch-" + "a".repeat(32)]: { item: "I2", step: "launch", state: "reserved" },
  });
  const second = `# Z\n\n## Current state\n\n- Owner thread: t-owner-1\n\n### Items\n\n| ID | State | Needs owner | Threads | After |\n| --- | --- | --- | --- | --- |\n| Z1 | in progress | no | t-owner-1 | |\n| REAL | pending | no | | |\n`;
  const { env } = makeFixture(
    t,
    {
      "dir-a": { "p-one.md": reservedPlan, "p-one.md.dispatch.json": reserved },
      "dir-b": { "p-one.md": second },
    },
    "t-owner-1",
    snap,
  );
  const res = runHook(env, JSON.stringify({ stop_hook_active: false }));
  assert.equal(res.status, 0);
  assert.deepEqual(JSON.parse(res.stdout), {
    decision: "block",
    reason: "Ready work remains: REAL. Continue with it before waiting.",
  });
});

void test("reserved dispatch receipt and unreadable dispatch receipt suppress readiness", (t) => {
  const snap = writeSnapshot(t, "t-owner-1");
  const own = `# P\n\n## Current state\n\n- Owner thread: t-owner-1\n\n### Items\n\n| ID | State | Needs owner | Threads | After |\n| --- | --- | --- | --- | --- |\n| I1 | in progress | no | t-owner-1 | |\n| I2 | pending | no | | |\n`;
  const reserved = JSON.stringify({
    ["launch-" + "a".repeat(32)]: { item: "I2", step: "launch", state: "reserved" },
  });
  const f1 = makeFixture(
    t,
    { plans: { "p-one.md": own, "p-one.md.dispatch.json": reserved } },
    "t-owner-1",
    snap,
  );
  const r1 = runHook(f1.env, JSON.stringify({ stop_hook_active: false }));
  assert.equal(r1.status, 0);
  assert.equal(r1.stdout, "{}\n");

  const f2 = makeFixture(
    t,
    { plans: { "p-one.md": own, "p-one.md.dispatch.json": "[" } },
    "t-owner-1",
    snap,
  );
  const r2 = runHook(f2.env, JSON.stringify({ stop_hook_active: false }));
  assert.equal(r2.status, 0);
  assert.equal(r2.stdout, "{}\n");

  const two = `${own}| I3 | pending | no | | |\n`;
  const f3 = makeFixture(
    t,
    { plans: { "p-one.md": two, "p-one.md.dispatch.json": reserved } },
    "t-owner-1",
    snap,
  );
  const r3 = runHook(f3.env, JSON.stringify({ stop_hook_active: false }));
  assert.equal(r3.status, 0);
  assert.deepEqual(JSON.parse(r3.stdout), {
    decision: "block",
    reason: "Ready work remains: I3. Continue with it before waiting.",
  });
});

function runOneAsync(env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [NATIVE_ENTRY, "hook", "stop"], {
      env,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.on("close", (code) => resolve({ code, stdout }));
    child.stdin.end("{}");
  });
}

void test("concurrent counter updates preserve every increment across 8 batches x 20 processes", async (t) => {
  for (let batch = 0; batch < 8; batch += 1) {
    const { env } = makeFixture(t, { plans: {} }, "t-owner-1");
    env.AO_HOOK_STOP = "off";
    let next = 0;
    const workers = Array.from({ length: 6 }, async () => {
      while (next < 20) {
        next += 1;
        const r = await runOneAsync(env);
        assert.equal(r.code, 0);
        assert.equal(r.stdout, "{}\n");
      }
    });
    await Promise.all(workers);
    const status = runHook(env, "", ["--status"]);
    assert.equal(status.status, 0);
    const lines = status.stdout.trim().split("\n");
    assert.equal(lines[0], "invocations: 20", `batch ${batch}: ${status.stdout}`);
    assert.equal(lines[1], "fast_exits: 20", `batch ${batch}: ${status.stdout}`);
  }
});
