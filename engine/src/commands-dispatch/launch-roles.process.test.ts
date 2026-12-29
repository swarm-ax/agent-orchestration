import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { skillFile } from "../skill-dir.ts";
import { runLaunch } from "./launch.ts";

const STAMP_RE = pythonRegex(String.raw`-(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$`);

const g = (models: string) =>
  `groups: [{ name: g, models: [${models}], status: ok, used_percent: 10, resets_at: 2030-01-02T00:00:00+00:00 }]`;
const ASSETS_CODEX_ONLY = `version: 1\nproviders:\n  - id: codex\n    status: ok\n    ${g("gpt-6-2-sol, gpt-6-1-terra, gpt-6-luna")}\n`;
const ASSETS_ALL = `${ASSETS_CODEX_ONLY}  - id: claudeAgent\n    status: ok\n    ${g("claude-opus-5-5, claude-sonnet-5-5")}\n`;
const VALID_SINGLE_PLAN =
  "# Wave plan\n\n## Current state\n\n- State: running\n- Owner: coordinator\n";
const VALID_MULTI_PLAN =
  "# Wave plan\n\n## Current state\n\n| ID | Item | State | Needs owner |\n| --- | --- | --- | --- |\n| alpha | First slice | queued | no |\n| beta | Second slice | queued | no |\n";
const INVALID_SINGLE_PLAN = "# Wave plan\n\nNo current state section here.\n";
const INVALID_MULTI_PLAN =
  "# Wave plan\n\n## Current state\n\n| Item | State | Needs owner |\n| --- | --- | --- |\n| First slice | queued | no |\n";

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
  const m =
    pyPayload !== undefined && payloadPath.endsWith(".json")
      ? STAMP_RE.exec((JSON.parse(pyPayload) as { clientRequestId?: string }).clientRequestId ?? "")
      : null;
  if (m !== null)
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), 0);
  return typeof pyReceipt?.ts === "string" ? Date.parse(pyReceipt.ts) : undefined;
}
const readLastRow = (file: string) =>
  JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1) ?? "{}") as Record<
    string,
    unknown
  >;
function stripVolatile(row: Record<string, unknown>): void {
  delete row.run_id;
  delete row.ts;
  delete row.idempotency_key;
}

const pyLaunch = (ctx: ReturnType<typeof box>, args: string[] = ["task.launch.yaml"]) =>
  spawnSync("python3", [skillFile("scripts/orch.py"), "launch", ...args], {
    cwd: ctx.cwd,
    env: ctx.env,
    encoding: "utf8",
  });

function parity(
  t: test.TestContext,
  ctx: ReturnType<typeof box>,
  args: string[],
  opts?: { expectedStatus?: number; payloadPath?: string; checkReceipt?: boolean },
) {
  const payloadPath = opts?.payloadPath ?? ctx.payload;
  const seedLedger = existsSync(ctx.file) ? readFileSync(ctx.file, "utf8") : undefined;
  const py = pyLaunch(ctx, args);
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

function specYaml(fields: Record<string, string>): string {
  return (
    Object.entries(fields)
      .map(([k, v]) => `${k}: ${v}`)
      .join("\n") + "\n"
  );
}

function writeOrchSpec(
  ctx: ReturnType<typeof box>,
  title: string,
  extra: Record<string, string> = {},
): void {
  writeFileSync(
    join(ctx.cwd, "task.launch.yaml"),
    specYaml({
      role: "orchestrator",
      title: JSON.stringify(title),
      repo: ".",
      ...(extra.brief_inputs === undefined ? { brief: "brief.txt" } : {}),
      available: "[codex:gpt-6-2-sol]",
      rubric:
        "{ size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 1 }",
      ...extra,
    }),
  );
}

function writeRevSpec(
  ctx: ReturnType<typeof box>,
  title: string,
  extra: Record<string, string> = {},
): void {
  writeFileSync(
    join(ctx.cwd, "task.launch.yaml"),
    specYaml({
      role: "reviewer",
      title: JSON.stringify(title),
      repo: ".",
      brief: "brief.txt",
      implementer: "gpt-6-2-sol",
      rubric:
        "{ size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }",
      ...extra,
    }),
  );
}

for (const tc of [
  {
    name: "reviewer stage 1 (different family)",
    assets: ASSETS_ALL,
    title: "review patch",
    extra: { available: "[codex:gpt-6-2-sol, claudeAgent:claude-opus-5-5]" },
    args: [],
  },
  {
    name: "reviewer stage 2 (same family, different model, spec available)",
    assets: ASSETS_CODEX_ONLY,
    title: "review patch",
    extra: { available: "[codex:gpt-6-2-sol, codex:gpt-6-1-terra]" },
    args: [],
  },
  {
    name: "reviewer stage 2 (same family, different model, cli --available)",
    assets: ASSETS_CODEX_ONLY,
    title: "review patch",
    extra: {},
    args: ["--available", "codex:gpt-6-2-sol,codex:gpt-6-1-terra"],
  },
  {
    name: "reviewer stage 3 (same model, fresh context, spec available)",
    assets: ASSETS_CODEX_ONLY,
    title: "review patch",
    extra: { available: "[codex:gpt-6-2-sol]" },
    args: [],
  },
  {
    name: "reviewer stage 3 (same model, fresh context, cli --available)",
    assets: ASSETS_CODEX_ONLY,
    title: "review patch",
    extra: {},
    args: ["--available", "codex:gpt-6-2-sol"],
  },
  {
    name: "reviewer implementer absent from cli --available uses previous implementation",
    assets: ASSETS_ALL,
    title: "review patch",
    extra: {},
    args: ["--available", "claudeAgent:claude-opus-5-5"],
  },
  {
    name: "reviewer codex harness",
    assets: ASSETS_CODEX_ONLY,
    title: "review codex",
    extra: { available: "[codex:gpt-6-2-sol]" },
    args: ["--harness", "codex"],
  },
]) {
  await test(`differential parity: ${tc.name}`, (t) => {
    const ctx = box(t, tc.assets);
    writeRevSpec(ctx, tc.title, tc.extra);
    parity(t, ctx, ["task.launch.yaml", ...tc.args], { expectedStatus: 0 });
  });
}

await test("differential parity: orchestrator without plan (provider switch)", (t) => {
  const ctx = box(t, ASSETS_ALL);
  writeOrchSpec(ctx, "coordinate wave", {
    available: "[codex:gpt-6-2-sol, claudeAgent:claude-opus-5-5]",
    rubric:
      "{ size: 1, uncertainty: 1, deps: 1, consequences: 1, verification: 1, coordination: 1 }",
  });
  const { pyPayload } = parity(t, ctx, ["task.launch.yaml"], { expectedStatus: 0 });
  assert.equal(pyPayload?.includes("provider switch (phase boundary, ask the user first):"), true);
  assert.equal(pyPayload.includes("(workers: 3+)"), true);
});

await test("differential parity: orchestrator without plan (single provider, no switch)", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  writeOrchSpec(ctx, "coordinate solo");
  const { pyPayload } = parity(t, ctx, ["task.launch.yaml"], { expectedStatus: 0 });
  assert.equal(pyPayload?.includes("provider switch"), false);
});

await test("differential parity: orchestrator with custom AGENT_ORCHESTRATION_ASSETS", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  const customAssets = join(ctx.cwd, "custom-assets.yaml");
  const otherDefault = join(ctx.cwd, "other-assets.yaml");
  writeFileSync(customAssets, ASSETS_CODEX_ONLY);
  writeFileSync(otherDefault, ASSETS_CODEX_ONLY);
  ctx.assetsPath = customAssets;
  writeOrchSpec(ctx, "custom assets wave");
  const spec = join(ctx.cwd, "task.launch.yaml");
  const py = spawnSync(
    "python3",
    [skillFile("scripts/orch.py"), "launch", "--assets", customAssets, spec],
    {
      cwd: ctx.cwd,
      env: { ...ctx.env, AGENT_ORCHESTRATION_ASSETS: otherDefault },
      encoding: "utf8",
    },
  );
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
  writeFileSync(join(ctx.plans, "wave.md"), VALID_SINGLE_PLAN);
  writeOrchSpec(ctx, "planned wave", { plan: ".config/agent-orchestration/plans/wave.md" });
  const { pyPayload } = parity(t, ctx, ["task.launch.yaml"], { expectedStatus: 0 });
  assert.equal(pyPayload?.includes("orch.py item handoff "), true);
  assert.equal(pyPayload.includes("--check-plan"), true);
});

await test("differential parity: orchestrator with valid multi-item plan", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  writeFileSync(join(ctx.plans, "multi.md"), VALID_MULTI_PLAN);
  writeOrchSpec(ctx, "multi wave", {
    plan: ".config/agent-orchestration/plans/multi.md",
    multi_item: "true",
  });
  const { pyPayload } = parity(t, ctx, ["task.launch.yaml"], { expectedStatus: 0 });
  assert.equal(pyPayload?.includes("--multi-item"), true);
  assert.equal(pyPayload.includes("stage or hold: give select/defer --plan "), true);
  assert.equal(pyPayload.includes("ready work: run orch.py item ready "), true);
  assert.equal(pyPayload.includes("fallback: use tick --managed"), true);
});

await test("differential parity: orchestrator with valid multi-item plan on codex and plain harness", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  writeFileSync(join(ctx.plans, "multi.md"), VALID_MULTI_PLAN);
  writeOrchSpec(ctx, "multi codex", {
    plan: ".config/agent-orchestration/plans/multi.md",
    multi_item: "true",
  });
  parity(t, ctx, ["task.launch.yaml", "--harness", "codex"], { expectedStatus: 0 });
});

await test("differential parity: orchestrator with valid single-item plan on plain harness", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  writeFileSync(join(ctx.plans, "wave.md"), VALID_SINGLE_PLAN);
  writeOrchSpec(ctx, "plain wave", {
    harness: "other",
    plan: ".config/agent-orchestration/plans/wave.md",
  });
  parity(t, ctx, ["task.launch.yaml"], { expectedStatus: 0, payloadPath: ctx.plainPayload });
});

for (const tc of [
  { name: "missing plan file", multi: false, content: undefined },
  { name: "single-item plan missing Current state", multi: false, content: INVALID_SINGLE_PLAN },
  { name: "multi-item plan missing ID column", multi: true, content: INVALID_MULTI_PLAN },
]) {
  await test(`differential parity: ${tc.name} removes stale payload and exits 1`, (t) => {
    const ctx = box(t, ASSETS_CODEX_ONLY);
    if (tc.content !== undefined) writeFileSync(join(ctx.plans, "bad.md"), tc.content);
    writeFileSync(ctx.payload, '{"modelSelection":{},"clientRequestId":"stale"}\n');
    writeOrchSpec(ctx, "bad plan", {
      plan: ".config/agent-orchestration/plans/bad.md",
      ...(tc.multi ? { multi_item: "true" } : {}),
    });
    const py = pyLaunch(ctx);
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
  writeFileSync(join(ctx.plans, "wave.md"), VALID_SINGLE_PLAN);
  writeOrchSpec(ctx, "compiled wave", {
    brief_inputs: "compiled-brief.txt",
    plan: ".config/agent-orchestration/plans/wave.md",
  });
  parity(t, ctx, ["task.launch.yaml"], { expectedStatus: 0, checkReceipt: true });
});

await test("paused plan defers without writing payload", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  writeFileSync(
    join(ctx.plans, "paused.md"),
    '# Paused\n\n## Current state\n\n<!-- orch:paused {"plan": "hold"} -->\n',
  );
  writeOrchSpec(ctx, "paused wave", { plan: ".config/agent-orchestration/plans/paused.md" });
  const ts = runLaunch(["task.launch.yaml"], ctx);
  assert.equal(ts.status, "defer");
  assert.equal(existsSync(ctx.payload), false);
});

await test("differential parity: compiled orchestrator with multi-item plan matches payload and receipt", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  writeFileSync(join(ctx.plans, "multi.md"), VALID_MULTI_PLAN);
  writeOrchSpec(ctx, "compiled multi", {
    brief_inputs: "compiled-brief.txt",
    plan: ".config/agent-orchestration/plans/multi.md",
    multi_item: "true",
  });
  parity(t, ctx, ["task.launch.yaml"], { expectedStatus: 0, checkReceipt: true });
});

await test("orchestrator with max_concurrent defers cleanly without writing payload", (t) => {
  const ctx = box(
    t,
    ASSETS_CODEX_ONLY.replace("  - id: codex\n", "  - id: codex\n    max_concurrent: 2\n"),
  );
  writeOrchSpec(ctx, "capped wave");
  assert.deepEqual(runLaunch(["task.launch.yaml"], ctx), {
    status: "defer",
    reason: "instance caps",
  });
  assert.equal(existsSync(ctx.payload), false);
});

await test("reviewer with uncataloged offer defers rather than dropping research note", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  writeRevSpec(ctx, "uncataloged review", { available: "[codex:gpt-6-2-sol, codex:gpt-6-1-sol]" });
  assert.deepEqual(runLaunch(["task.launch.yaml"], ctx), {
    status: "defer",
    reason: "reviewer skip notes need Python",
  });
  assert.equal(existsSync(ctx.payload), false);
});

await test("F1a: link/../wave.md follows symlink before collapsing .. and defers on paused target", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  mkdirSync(join(ctx.cwd, "real/nested"), { recursive: true });
  writeFileSync(join(ctx.cwd, "wave.md"), VALID_SINGLE_PLAN);
  writeFileSync(
    join(ctx.cwd, "real/wave.md"),
    '# Wave\n\n## Current state\n\n<!-- orch:paused {"plan": "hold"} -->\n',
  );
  symlinkSync(join(ctx.cwd, "real/nested"), join(ctx.cwd, "link"));
  writeOrchSpec(ctx, "symlink wave", { plan: "link/../wave.md" });
  const py = pyLaunch(ctx);
  assert.equal(py.status, 0, py.stdout + py.stderr);
  assert.equal(py.stdout.includes("action: hold plan wave"), true);
  assert.equal(existsSync(ctx.payload), false);
  const ts = runLaunch(["task.launch.yaml"], ctx);
  assert.equal(ts.status, "defer", JSON.stringify(ts));
  assert.equal(existsSync(ctx.payload), false);
});

await test("F1b: quoted plan with trailing space is preserved and rejected like Python", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  writeFileSync(join(ctx.cwd, "wave.md"), VALID_SINGLE_PLAN);
  writeOrchSpec(ctx, "trailing space wave", { plan: '"wave.md "' });
  parity(t, ctx, ["task.launch.yaml"], { expectedStatus: 1 });
  assert.equal(existsSync(ctx.payload), false);
});

await test("F2: invalid plan with default harness removes only .payload.json, preserving .payload.txt", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  writeFileSync(join(ctx.plans, "bad.md"), INVALID_SINGLE_PLAN);
  const staleJson = '{"modelSelection":{},"clientRequestId":"stale"}\n';
  const staleTxt = "<!-- orch.py launch payload -->\nkeep me\n";
  writeFileSync(ctx.payload, staleJson);
  writeFileSync(ctx.plainPayload, staleTxt);
  writeOrchSpec(ctx, "bad plan dual", { plan: ".config/agent-orchestration/plans/bad.md" });
  const py = pyLaunch(ctx);
  assert.equal(py.status, 1, py.stdout + py.stderr);
  assert.equal(existsSync(ctx.payload), false);
  assert.equal(existsSync(ctx.plainPayload), true);
  assert.equal(readFileSync(ctx.plainPayload, "utf8"), staleTxt);
  writeFileSync(ctx.payload, staleJson);
  const ts = runLaunch(["task.launch.yaml"], ctx);
  assert.equal(ts.status, "handled");
  assert.equal(ts.exitCode, 1);
  assert.equal(ts.stdout, py.stdout);
  assert.equal(ts.stderr, py.stderr);
  assert.equal(existsSync(ctx.payload), false);
  assert.equal(existsSync(ctx.plainPayload), true);
  assert.equal(readFileSync(ctx.plainPayload, "utf8"), staleTxt);
});

await test("F3: provider without effort_key removes stale payload and matches Python output", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY.replace("id: codex", "id: custompool"));
  const staleJson = '{"modelSelection":{},"clientRequestId":"stale"}\n';
  writeFileSync(ctx.payload, staleJson);
  writeFileSync(
    join(ctx.cwd, "task.launch.yaml"),
    specYaml({
      role: "implementer",
      title: '"no effort key"',
      repo: ".",
      brief: "brief.txt",
      available: "[custompool:gpt-6-2-sol]",
      rubric:
        "{ size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }",
    }),
  );
  const py = pyLaunch(ctx);
  assert.equal(py.status, 1, py.stdout + py.stderr);
  assert.equal(existsSync(ctx.payload), false);
  writeFileSync(ctx.payload, staleJson);
  const ts = runLaunch(["task.launch.yaml"], ctx);
  assert.equal(ts.status, "handled");
  assert.equal(ts.exitCode, 1);
  assert.equal(ts.stdout, py.stdout);
  assert.equal(ts.stderr, py.stderr);
  assert.equal(existsSync(ctx.payload), false);
});
await test("F4: model header uses colon separator for model IDs containing colon", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY.replace("gpt-6-2-sol", '"openai:gpt-6-2-sol"'));
  writeOrchSpec(ctx, "colon model id", { available: '["codex:openai:gpt-6-2-sol"]' });
  const { pyPayload } = parity(t, ctx, ["task.launch.yaml"], { expectedStatus: 0 });
  assert.equal(pyPayload?.includes("model: codex:openai:gpt-6-2-sol @ low (rung 1 of "), true);
});
await test("F1c: invalid UTF-8 symlink target defers instead of decoding to U+FFFD", (t) => {
  const ctx = box(t, ASSETS_CODEX_ONLY);
  mkdirSync(join(ctx.cwd, "\uFFFD/n"), { recursive: true });
  writeFileSync(join(ctx.cwd, "\uFFFD/wave.md"), VALID_SINGLE_PLAN);
  const setup = spawnSync(
    "python3",
    [
      "-c",
      'import os,sys; d=sys.argv[1].encode(); os.makedirs(d+b"/\\xff/n",exist_ok=True); open(d+b"/\\xff/wave.md","wb").write(b"# W\\n\\n## Current state\\n\\n<!-- orch:paused {\\"plan\\": \\"hold\\"} -->\\n"); os.symlink(b"\\xff/n",d+b"/badlink")',
      ctx.cwd,
    ],
    { encoding: "utf8" },
  );
  assert.equal(setup.status, 0, setup.stderr);
  writeOrchSpec(ctx, "invalid utf8 symlink", { plan: "badlink/../wave.md" });
  const py = pyLaunch(ctx);
  assert.equal(py.status, 0, py.stdout + py.stderr);
  assert.equal(py.stdout.includes("action: hold plan wave"), true);
  assert.equal(existsSync(ctx.payload), false);
  const ts = runLaunch(["task.launch.yaml"], ctx);
  assert.deepEqual(ts, { status: "defer", reason: "plan path needs Python" });
  assert.equal(existsSync(ctx.payload), false);
});

await test("reviewer below-tier over-pace offer defers rather than dropping note (Case a)", (t) => {
  const now = Date.now();
  const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}+00:00`;
  const assets = `version: 1\nproviders:\n  - id: codex\n    status: ok\n    windows: [{ window: 7d, used_percent: 90, resets_at: "${iso(now + 5 * 86400e3)}", observed_at: "${iso(now - 300e3)}" }]\n    groups: [{ name: g, models: [gpt-6-luna], status: ok }]\n  - id: claudeAgent\n    status: ok\n    groups: [{ name: g, models: [claude-opus-5-5], status: ok }]\n`;
  const ctx = box(t, assets);
  writeRevSpec(ctx, "pace skip", {
    available: "[claudeAgent:claude-opus-5-5, codex:gpt-6-luna]",
    rubric:
      "{ size: 2, uncertainty: 2, deps: 1, consequences: 0, verification: 1, coordination: 0 }",
  });
  const py = pyLaunch(ctx);
  assert.equal(py.status, 0, py.stdout + py.stderr);
  assert.equal(py.stdout.includes("note: over pace:"), true);
  assert.deepEqual(runLaunch(["task.launch.yaml"], ctx), {
    status: "defer",
    reason: "reviewer skip notes need Python",
  });
});
await test("reviewer below-tier effort-restricted offer defers rather than dropping note (Case b)", (t) => {
  const assets = `version: 1\nproviders:\n  - id: codex\n    status: ok\n    efforts: [low]\n    ${g("gpt-6-2-sol")}\n  - id: claudeAgent\n    status: ok\n    ${g("claude-opus-5-5, claude-sonnet-5-5")}\n`;
  const ctx = box(t, assets);
  writeRevSpec(ctx, "effort skip", {
    implementer: "claude-sonnet-5-5",
    available: "[codex:gpt-6-2-sol, claudeAgent:claude-opus-5-5]",
    rubric:
      "{ size: 2, uncertainty: 2, deps: 1, consequences: 0, verification: 1, coordination: 0 }",
  });
  const py = pyLaunch(ctx);
  assert.equal(py.status, 0, py.stdout + py.stderr);
  assert.equal(py.stdout.includes("note: no offered effort reaches 50: codex:gpt-6-2-sol"), true);
  assert.deepEqual(runLaunch(["task.launch.yaml"], ctx), {
    status: "defer",
    reason: "reviewer skip notes need Python",
  });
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
