import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { skillFile } from "../skill-dir.ts";
import { runLaunch } from "./launch.ts";

const STAMP_RE = pythonRegex(String.raw`-(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$`);

const ASSETS_ALL = `version: 1
providers:
  - id: codex
    status: ok
    groups:
      - name: g
        models: [gpt-6-2-sol, gpt-6-1-terra, gpt-6-luna]
        status: ok
        used_percent: 10
        resets_at: 2030-01-02T00:00:00+00:00
  - id: claudeAgent
    status: ok
    groups:
      - name: g
        models: [claude-opus-5-5, claude-sonnet-5-5]
        status: ok
        used_percent: 10
        resets_at: 2030-01-02T00:00:00+00:00
`;

const ASSETS_CODEX_ONLY = `version: 1
providers:
  - id: codex
    status: ok
    groups:
      - name: g
        models: [gpt-6-2-sol, gpt-6-1-terra, gpt-6-luna]
        status: ok
        used_percent: 10
        resets_at: 2030-01-02T00:00:00+00:00
`;

const VALID_SINGLE_PLAN = `# Wave plan

## Current state

- State: running
- Owner: coordinator
`;

const VALID_MULTI_PLAN = `# Wave plan

## Current state

| ID | Item | State | Needs owner |
| --- | --- | --- | --- |
| alpha | First slice | queued | no |
| beta | Second slice | queued | no |
`;

const INVALID_SINGLE_PLAN = `# Wave plan

No current state section here.
`;

const INVALID_MULTI_PLAN = `# Wave plan

## Current state

| Item | State | Needs owner |
| --- | --- | --- |
| First slice | queued | no |
`;

function box(t: test.TestContext, assets = ASSETS_ALL) {
  const cwd = mkdtempSync(join(tmpdir(), "ln5b-launch-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const state = join(cwd, ".config/agent-orchestration");
  mkdirSync(join(state, "plans"), { recursive: true });
  mkdirSync(join(cwd, ".agents"));
  writeFileSync(join(cwd, ".agents/orchestration.md"), "- Repo-name: orchard\n");
  const assetsPath = join(state, "assets.yaml");
  writeFileSync(assetsPath, assets);
  writeFileSync(join(cwd, "brief.txt"), "GOAL: Execute slice.\n");
  writeFileSync(
    join(cwd, "compiled-brief.txt"),
    "GOAL: Coordinate wave.\nCONTEXT / KNOWN FACTS: Two items ready.\nVERIFICATION: Run checks.\n",
  );
  const env: Record<string, string | undefined> = {
    HOME: cwd,
    PATH: process.env.PATH,
    _AO_HANDED_OFF: "1",
    LANG: "C.UTF-8",
    TZ: "UTC",
  };
  return {
    cwd,
    state,
    plans: join(state, "plans"),
    env,
    assetsPath,
    repoRoot: cwd,
    file: join(state, "ledger.jsonl"),
    payload: join(cwd, "task.payload.json"),
    plainPayload: join(cwd, "task.payload.txt"),
  };
}

function readPinnedNow(
  pyPayload: string | undefined,
  payloadPath: string,
  pyReceipt: Record<string, unknown> | undefined,
): number | undefined {
  if (pyPayload !== undefined && payloadPath.endsWith(".json")) {
    const parsed = JSON.parse(pyPayload) as { clientRequestId?: string };
    const m = STAMP_RE.exec(parsed.clientRequestId ?? "");
    if (m !== null) {
      return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), 0);
    }
  }
  return typeof pyReceipt?.ts === "string" ? Date.parse(pyReceipt.ts) : undefined;
}

function readLastRow(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1) ?? "{}") as Record<
    string,
    unknown
  >;
}

function stripVolatile(row: Record<string, unknown>): void {
  delete row.run_id;
  delete row.ts;
  delete row.idempotency_key;
}

function parity(
  t: test.TestContext,
  ctx: ReturnType<typeof box>,
  args: string[],
  opts?: { expectedStatus?: number; payloadPath?: string; checkReceipt?: boolean },
) {
  const payloadPath = opts?.payloadPath ?? ctx.payload;
  const seedLedger = existsSync(ctx.file) ? readFileSync(ctx.file, "utf8") : undefined;
  const py = spawnSync("python3", [skillFile("scripts/orch.py"), "launch", ...args], {
    cwd: ctx.cwd,
    env: ctx.env,
    encoding: "utf8",
  });
  if (opts?.expectedStatus !== undefined)
    assert.equal(py.status, opts.expectedStatus, py.stdout + py.stderr);
  const pyPayload = existsSync(payloadPath) ? readFileSync(payloadPath, "utf8") : undefined;
  const pyReceipt =
    opts?.checkReceipt === true && existsSync(ctx.file) ? readLastRow(ctx.file) : undefined;
  const pinnedNow = readPinnedNow(pyPayload, payloadPath, pyReceipt);
  if (pinnedNow !== undefined) t.mock.timers.enable({ apis: ["Date"], now: pinnedNow });
  rmSync(payloadPath, { force: true });
  if (seedLedger !== undefined) writeFileSync(ctx.file, seedLedger);
  else rmSync(ctx.file, { force: true });

  const ts = runLaunch(args, ctx);
  assert.equal(ts.status, "handled", JSON.stringify(ts));
  assert.equal(ts.exitCode, py.status, `exitCode mismatch:\nPY:\n${py.stdout}\nTS:\n${ts.stdout}`);
  assert.equal(ts.stderr, py.stderr);
  const tsPayload = existsSync(payloadPath) ? readFileSync(payloadPath, "utf8") : undefined;
  if (pyReceipt !== undefined) {
    const tsReceipt = readLastRow(ctx.file);
    assert.equal(typeof tsReceipt.run_id, "string");
    assert.equal(
      ts.stdout,
      py.stdout.replaceAll(String(pyReceipt.run_id), String(tsReceipt.run_id)),
    );
    stripVolatile(pyReceipt);
    stripVolatile(tsReceipt);
    assert.deepEqual(tsReceipt, pyReceipt);
  } else {
    assert.equal(ts.stdout, py.stdout);
  }
  assert.equal(tsPayload, pyPayload);
  return { py, ts, pyPayload };
}

for (const tc of [
  {
    name: "reviewer stage 1 (different family)",
    assets: ASSETS_ALL,
    spec: `role: reviewer
title: "review patch"
repo: .
brief: brief.txt
implementer: gpt-6-2-sol
available: [codex:gpt-6-2-sol, claudeAgent:claude-opus-5-5]
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }
`,
    args: [],
  },
  {
    name: "reviewer stage 2 (same family, different model, spec available)",
    assets: ASSETS_CODEX_ONLY,
    spec: `role: reviewer
title: "review patch"
repo: .
brief: brief.txt
implementer: gpt-6-2-sol
available: [codex:gpt-6-2-sol, codex:gpt-6-1-terra]
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }
`,
    args: [],
  },
  {
    name: "reviewer stage 2 (same family, different model, cli --available)",
    assets: ASSETS_CODEX_ONLY,
    spec: `role: reviewer
title: "review patch"
repo: .
brief: brief.txt
implementer: gpt-6-2-sol
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }
`,
    args: ["--available", "codex:gpt-6-2-sol,codex:gpt-6-1-terra"],
  },
  {
    name: "reviewer stage 3 (same model, fresh context, spec available)",
    assets: ASSETS_CODEX_ONLY,
    spec: `role: reviewer
title: "review patch"
repo: .
brief: brief.txt
implementer: gpt-6-2-sol
available: [codex:gpt-6-2-sol]
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }
`,
    args: [],
  },
  {
    name: "reviewer stage 3 (same model, fresh context, cli --available)",
    assets: ASSETS_CODEX_ONLY,
    spec: `role: reviewer
title: "review patch"
repo: .
brief: brief.txt
implementer: gpt-6-2-sol
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }
`,
    args: ["--available", "codex:gpt-6-2-sol"],
  },
  {
    name: "reviewer implementer absent from cli --available uses previous implementation",
    assets: ASSETS_ALL,
    spec: `role: reviewer
title: "review patch"
repo: .
brief: brief.txt
implementer: gpt-6-2-sol
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }
`,
    args: ["--available", "claudeAgent:claude-opus-5-5"],
  },
  {
    name: "reviewer codex harness",
    assets: ASSETS_CODEX_ONLY,
    spec: `role: reviewer
title: "review codex"
repo: .
brief: brief.txt
implementer: gpt-6-2-sol
available: [codex:gpt-6-2-sol]
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }
`,
    args: ["--harness", "codex"],
  },
]) {
  await test(`differential parity: ${tc.name}`, (t) => {
    const ctx = box(t, tc.assets);
    writeFileSync(join(ctx.cwd, "task.launch.yaml"), tc.spec);
    parity(t, ctx, ["task.launch.yaml", ...tc.args], { expectedStatus: 0 });
  });
}

await test("differential parity: orchestrator without plan (provider switch)", (t) => {
  const ctx = box(t, ASSETS_ALL);
  writeFileSync(
    join(ctx.cwd, "task.launch.yaml"),
    `role: orchestrator
title: "coordinate wave"
repo: .
brief: brief.txt
available: [codex:gpt-6-2-sol, claudeAgent:claude-opus-5-5]
rubric: { size: 1, uncertainty: 1, deps: 1, consequences: 1, verification: 1, coordination: 1 }
`,
  );
  const { pyPayload } = parity(t, ctx, ["task.launch.yaml"], { expectedStatus: 0 });
  assert.equal(pyPayload?.includes("provider switch (phase boundary, ask the user first):"), true);
  assert.equal(pyPayload.includes("(workers: 3+)"), true);
});

await test("differential parity: orchestrator without plan (single provider, no switch)", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  writeFileSync(
    join(ctx.cwd, "task.launch.yaml"),
    `role: orchestrator
title: "coordinate solo"
repo: .
brief: brief.txt
available: [codex:gpt-6-2-sol]
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 1 }
`,
  );
  const { pyPayload } = parity(t, ctx, ["task.launch.yaml"], { expectedStatus: 0 });
  assert.equal(pyPayload?.includes("provider switch"), false);
});

await test("differential parity: orchestrator with custom AGENT_ORCHESTRATION_ASSETS", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  const customAssets = join(ctx.cwd, "custom-assets.yaml");
  writeFileSync(customAssets, ASSETS_CODEX_ONLY);
  ctx.assetsPath = customAssets;
  writeFileSync(
    join(ctx.cwd, "task.launch.yaml"),
    `role: orchestrator
title: "custom assets wave"
repo: .
brief: brief.txt
available: [codex:gpt-6-2-sol]
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 1 }
`,
  );
  // Verify exact byte-for-byte parity when both sides agree the assets path is non-default.
  const spec = join(ctx.cwd, "task.launch.yaml");
  const otherDefault = join(ctx.cwd, "other-assets.yaml");
  writeFileSync(otherDefault, ASSETS_CODEX_ONLY);
  const pyArgs = ["--assets", customAssets, spec];
  const py = spawnSync("python3", [skillFile("scripts/orch.py"), "launch", ...pyArgs], {
    cwd: ctx.cwd,
    env: { ...ctx.env, AGENT_ORCHESTRATION_ASSETS: otherDefault },
    encoding: "utf8",
  });
  assert.equal(py.status, 0, py.stdout + py.stderr);
  const parsed = JSON.parse(readFileSync(ctx.payload, "utf8")) as { clientRequestId: string };
  const m = STAMP_RE.exec(parsed.clientRequestId);
  assert.ok(m !== null);
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), 0),
  });
  const pyPayload = readFileSync(ctx.payload, "utf8");
  rmSync(ctx.payload, { force: true });
  const ts = runLaunch([spec], {
    ...ctx,
    assetsPath: customAssets,
    env: { ...ctx.env, AGENT_ORCHESTRATION_ASSETS: otherDefault },
  });
  assert.equal(ts.status, "handled");
  assert.equal(ts.exitCode, 0);
  assert.equal(ts.stdout, py.stdout);
  assert.equal(ts.stderr, py.stderr);
  assert.equal(readFileSync(ctx.payload, "utf8"), pyPayload);
  assert.ok(pyPayload.includes(`--assets ${customAssets}`));
});

await test("differential parity: orchestrator with valid single-item plan", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  const planFile = join(ctx.plans, "wave.md");
  writeFileSync(planFile, VALID_SINGLE_PLAN);
  writeFileSync(
    join(ctx.cwd, "task.launch.yaml"),
    `role: orchestrator
title: "planned wave"
repo: .
brief: brief.txt
plan: .config/agent-orchestration/plans/wave.md
available: [codex:gpt-6-2-sol]
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 1 }
`,
  );
  const { pyPayload } = parity(t, ctx, ["task.launch.yaml"], { expectedStatus: 0 });
  assert.equal(pyPayload?.includes("orch.py item handoff "), true);
  assert.equal(pyPayload.includes("--check-plan"), true);
});

await test("differential parity: orchestrator with valid multi-item plan", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  const planFile = join(ctx.plans, "multi.md");
  writeFileSync(planFile, VALID_MULTI_PLAN);
  writeFileSync(
    join(ctx.cwd, "task.launch.yaml"),
    `role: orchestrator
title: "multi wave"
repo: .
brief: brief.txt
plan: .config/agent-orchestration/plans/multi.md
multi_item: true
available: [codex:gpt-6-2-sol]
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 1 }
`,
  );
  const { pyPayload } = parity(t, ctx, ["task.launch.yaml"], { expectedStatus: 0 });
  assert.equal(pyPayload?.includes("--multi-item"), true);
  assert.equal(pyPayload.includes("stage or hold: give select/defer --plan "), true);
  assert.equal(pyPayload.includes("ready work: run orch.py item ready "), true);
  assert.equal(pyPayload.includes("fallback: use tick --managed"), true);
});

await test("differential parity: orchestrator with valid multi-item plan on codex and plain harness", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  const planFile = join(ctx.plans, "multi.md");
  writeFileSync(planFile, VALID_MULTI_PLAN);
  writeFileSync(
    join(ctx.cwd, "task.launch.yaml"),
    `role: orchestrator
title: "multi codex"
repo: .
brief: brief.txt
plan: .config/agent-orchestration/plans/multi.md
multi_item: true
available: [codex:gpt-6-2-sol]
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 1 }
`,
  );
  parity(t, ctx, ["task.launch.yaml", "--harness", "codex"], { expectedStatus: 0 });
});

await test("differential parity: orchestrator with valid single-item plan on plain harness", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  const planFile = join(ctx.plans, "wave.md");
  writeFileSync(planFile, VALID_SINGLE_PLAN);
  writeFileSync(
    join(ctx.cwd, "task.launch.yaml"),
    `role: orchestrator
title: "plain wave"
repo: .
brief: brief.txt
harness: other
plan: .config/agent-orchestration/plans/wave.md
available: [codex:gpt-6-2-sol]
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 1 }
`,
  );
  parity(t, ctx, ["task.launch.yaml"], { expectedStatus: 0, payloadPath: ctx.plainPayload });
});

for (const tc of [
  { name: "missing plan file", multi: false, content: undefined },
  { name: "single-item plan missing Current state", multi: false, content: INVALID_SINGLE_PLAN },
  { name: "multi-item plan missing ID column", multi: true, content: INVALID_MULTI_PLAN },
]) {
  await test(`differential parity: ${tc.name} removes stale payload and exits 1`, (t) => {
    const ctx = box(t, ASSETS_CODEX_ONLY);
    const planFile = join(ctx.plans, "bad.md");
    if (tc.content !== undefined) writeFileSync(planFile, tc.content);
    writeFileSync(ctx.payload, '{"modelSelection":{},"clientRequestId":"stale"}\n');
    writeFileSync(
      join(ctx.cwd, "task.launch.yaml"),
      `role: orchestrator
title: "bad plan"
repo: .
brief: brief.txt
plan: .config/agent-orchestration/plans/bad.md
${tc.multi ? "multi_item: true\n" : ""}available: [codex:gpt-6-2-sol]
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 1 }
`,
    );
    const py = spawnSync("python3", [skillFile("scripts/orch.py"), "launch", "task.launch.yaml"], {
      cwd: ctx.cwd,
      env: ctx.env,
      encoding: "utf8",
    });
    assert.equal(py.status, 1, py.stdout + py.stderr);
    assert.equal(existsSync(ctx.payload), false);
    writeFileSync(ctx.payload, '{"modelSelection":{},"clientRequestId":"stale"}\n');
    const ts = runLaunch(["task.launch.yaml"], ctx);
    assert.equal(ts.status, "handled");
    assert.equal(ts.exitCode, 1);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.equal(existsSync(ctx.payload), false);
  });
}

await test("differential parity: compiled orchestrator with single-item plan matches payload and receipt", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  const planFile = join(ctx.plans, "wave.md");
  writeFileSync(planFile, VALID_SINGLE_PLAN);
  writeFileSync(
    join(ctx.cwd, "task.launch.yaml"),
    `role: orchestrator
title: "compiled wave"
repo: .
brief_inputs: compiled-brief.txt
plan: .config/agent-orchestration/plans/wave.md
available: [codex:gpt-6-2-sol]
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 1 }
`,
  );
  parity(t, ctx, ["task.launch.yaml"], { expectedStatus: 0, checkReceipt: true });
});

await test("paused plan defers without writing payload", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  const planFile = join(ctx.plans, "paused.md");
  writeFileSync(
    planFile,
    '# Paused\n\n## Current state\n\n<!-- orch:paused {"plan": "hold"} -->\n',
  );
  writeFileSync(
    join(ctx.cwd, "task.launch.yaml"),
    `role: orchestrator
title: "paused wave"
repo: .
brief: brief.txt
plan: .config/agent-orchestration/plans/paused.md
available: [codex:gpt-6-2-sol]
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 1 }
`,
  );
  const ts = runLaunch(["task.launch.yaml"], ctx);
  assert.equal(ts.status, "defer");
  assert.equal(existsSync(ctx.payload), false);
});

await test("differential parity: compiled orchestrator with multi-item plan matches payload and receipt", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  const planFile = join(ctx.plans, "multi.md");
  writeFileSync(planFile, VALID_MULTI_PLAN);
  writeFileSync(
    join(ctx.cwd, "task.launch.yaml"),
    `role: orchestrator
title: "compiled multi"
repo: .
brief_inputs: compiled-brief.txt
plan: .config/agent-orchestration/plans/multi.md
multi_item: true
available: [codex:gpt-6-2-sol]
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 1 }
`,
  );
  parity(t, ctx, ["task.launch.yaml"], { expectedStatus: 0, checkReceipt: true });
});

await test("orchestrator with max_concurrent defers cleanly without writing payload", (t) => {
  const assets = ASSETS_CODEX_ONLY.replace(
    "  - id: codex\n",
    "  - id: codex\n    max_concurrent: 2\n",
  );
  const ctx = box(t, assets);
  writeFileSync(
    join(ctx.cwd, "task.launch.yaml"),
    `role: orchestrator
title: "capped wave"
repo: .
brief: brief.txt
available: [codex:gpt-6-2-sol]
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 1 }
`,
  );
  const ts = runLaunch(["task.launch.yaml"], ctx);
  assert.deepEqual(ts, { status: "defer", reason: "instance caps" });
  assert.equal(existsSync(ctx.payload), false);
});

await test("reviewer with uncataloged offer defers rather than dropping research note", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  writeFileSync(
    join(ctx.cwd, "task.launch.yaml"),
    `role: reviewer
title: "uncataloged review"
repo: .
brief: brief.txt
implementer: gpt-6-2-sol
available: [codex:gpt-6-2-sol, codex:gpt-6-1-sol]
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }
`,
  );
  const ts = runLaunch(["task.launch.yaml"], ctx);
  assert.deepEqual(ts, { status: "defer", reason: "reviewer skip notes need Python" });
  assert.equal(existsSync(ctx.payload), false);
});

await test("compiled reviewer stays deferred for LN-5c", (t) => {
  const ctx = box(t, ASSETS_ALL);
  writeFileSync(
    join(ctx.cwd, "task.launch.yaml"),
    `role: reviewer
title: "compiled review"
repo: .
brief_inputs: compiled-brief.txt
implementer: gpt-6-2-sol
available: [codex:gpt-6-2-sol, claudeAgent:claude-opus-5-5]
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }
`,
  );
  const ts = runLaunch(["task.launch.yaml"], ctx);
  assert.deepEqual(ts, { status: "defer", reason: "compiled reviewer path filtering" });
  assert.equal(existsSync(ctx.payload), false);
});
