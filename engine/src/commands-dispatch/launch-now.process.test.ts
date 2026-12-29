// Differential parity and zero-write defer tests for `launch --now`, `--paths`, `--repo`, and
// deferred `--ledger` (P-Select-Now+Tel 1b-A, Part of #618, Part of #2966).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { skillFile } from "../skill-dir.ts";
import { runLaunch } from "./launch.ts";

const HAND_BRIEF =
  "GOAL: Fix parser.\nCONTEXT / KNOWN FACTS: Quotes fail.\nVERIFICATION: Run tests.\n";
const HAND_SPEC = `role: implementer
title: prune cherry
repo: .
brief: brief.txt
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }
available: [codex:gpt-6-2-sol]
workspace: { strategy: root }
`;
const COMPILED_SPEC = HAND_SPEC.replace("brief: brief.txt", "brief_inputs: brief.txt");
const ENGINE_CLI = join(import.meta.dirname, "..", "cli.ts");

function box(t: test.TestContext, spec = HAND_SPEC) {
  const cwd = mkdtempSync(join(tmpdir(), "launch-now-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const state = join(cwd, ".config/agent-orchestration");
  mkdirSync(join(state, "plans"), { recursive: true });
  mkdirSync(join(cwd, ".agents"));
  writeFileSync(join(cwd, ".agents/orchestration.md"), "- Repo-name: orchard\n");
  const assetsPath = join(state, "assets.yaml");
  writeFileSync(
    assetsPath,
    `version: 1
providers:
  - id: codex
    status: ok
    groups:
      - name: g
        models: [gpt-6-2-sol]
        status: ok
        used_percent: 10
        resets_at: 2030-01-02T00:00:00+00:00
`,
  );
  writeFileSync(join(cwd, "brief.txt"), HAND_BRIEF);
  writeFileSync(join(cwd, "task.launch.yaml"), spec);
  const env = {
    HOME: cwd,
    PATH: process.env.PATH,
    _AO_HANDED_OFF: "1",
    LANG: "C.UTF-8",
    AO_ENGINE: "python",
  };
  return {
    cwd,
    env,
    assetsPath,
    repoRoot: cwd,
    defaultLedger: join(state, "ledger.jsonl"),
    payload: join(cwd, "task.payload.json"),
  };
}

function runPy(cwd: string, env: NodeJS.ProcessEnv, args: readonly string[]) {
  return spawnSync("python3", [skillFile("scripts/orch.py"), "launch", ...args], {
    cwd,
    env,
    encoding: "utf8",
  });
}

function cooldownRow(ts: string, until: string): string {
  return (
    JSON.stringify({
      event: "capacity",
      provider: "codex",
      model: "gpt-6-2-sol",
      ts,
      until,
      step: 0,
    }) + "\n"
  );
}

function assertNoWrites(ctx: ReturnType<typeof box>, extraPaths: readonly string[] = []) {
  assert.equal(existsSync(ctx.payload), false, "payload should not be written");
  assert.equal(existsSync(ctx.defaultLedger), false, "default ledger should not be written");
  for (const path of extraPaths) {
    assert.equal(existsSync(path), false, `${path} should not be written`);
  }
}

for (const [label, extra] of [
  ["--now with Z", ["--now", "2026-11-26T12:34:56Z"]],
  ["--now=Z attached", ["--now=2026-11-26T12:34:56Z"]],
  ["--now with positive offset", ["--now", "2026-11-26T12:34:56+02:00"]],
  ["--now with negative offset", ["--now=2026-11-26T07:15:00-05:00"]],
  [
    "--now last-wins after naive",
    ["--now", "2026-11-26T12:00:00", "--now", "2026-11-26T13:00:00Z"],
  ],
  ["--now last-wins attached", ["--now=2026-11-26T10:00:00Z", "--now=2026-11-26T13:30:00+02:00"]],
] as const) {
  await test(`differential parity with Python: ${label}`, (t) => {
    const ctx = box(t);
    const args = ["task.launch.yaml", ...extra];
    const py = runPy(ctx.cwd, ctx.env, args);
    assert.equal(py.status, 0, py.stdout + py.stderr);
    const expectedPayload = readFileSync(ctx.payload, "utf8");
    rmSync(ctx.payload, { force: true });

    const ts = runLaunch(args, ctx);
    assert.equal(ts.status, "handled", JSON.stringify(ts));
    assert.equal(ts.exitCode, py.status);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.equal(readFileSync(ctx.payload, "utf8"), expectedPayload);
    assert.equal(existsSync(ctx.defaultLedger), false);
  });
}

await test("F1: --now reaches ranking (active cooldown at --now, expired now)", (t) => {
  const ctx = box(t);
  writeFileSync(
    ctx.defaultLedger,
    cooldownRow("2026-11-26T11:55:00+00:00", "2026-11-26T12:10:00+00:00"),
  );
  const args = ["task.launch.yaml", "--now", "2026-11-26T12:00:00Z"];
  const py = runPy(ctx.cwd, ctx.env, args);
  assert.equal(py.status, 3, py.stdout + py.stderr);
  assert.equal(existsSync(ctx.payload), false);

  const ts = runLaunch(args, ctx);
  assert.equal(ts.status, "handled", JSON.stringify(ts));
  assert.equal(ts.exitCode, 3);
  assert.equal(existsSync(ctx.payload), false);
});

await test("compiled launch routes --now and repeated --paths natively", (t) => {
  const ctx = box(t, COMPILED_SPEC);
  const args = [
    "task.launch.yaml",
    "--now",
    "2026-11-26T12:34:56+02:00",
    "--paths=src/a.ts",
    "--paths",
    "src/b.ts",
    "src/c.ts",
  ];
  const ts = runLaunch(args, ctx);
  assert.equal(ts.status, "handled", JSON.stringify(ts));
  assert.equal(ts.exitCode, 0, ts.stdout + ts.stderr);

  const payload = JSON.parse(readFileSync(ctx.payload, "utf8")) as { clientRequestId: string };
  assert.equal(payload.clientRequestId, "launch-prune-cherry-codex-gpt-6-2-sol-low-202611261034");

  const row = JSON.parse(readFileSync(ctx.defaultLedger, "utf8").trim()) as {
    ts: string;
    paths: string[];
  };
  assert.equal(row.ts, "2026-11-26T12:34:56+02:00");
  assert.deepEqual(row.paths, ["src/a.ts", "src/b.ts", "src/c.ts"]);
});

for (const [label, extra, expectedReason] of [
  ["unparseable --now", ["--now", "not-a-date"], "--now needs argparse"],
  ["date-only --now", ["--now", "2026-11-26"], "--now needs argparse"],
  ["naive --now", ["--now", "2026-11-26T12:00:00"], "--now needs argparse"],
  ["fractional --now", ["--now", "2026-11-26T12:00:00.5Z"], "--now needs argparse"],
  ["out-of-range --now", ["--now", "2026-13-01T00:00:00Z"], "--now needs argparse"],
  [
    "bad final --now after valid",
    ["--now=2026-11-26T12:00:00Z", "--now=bad"],
    "--now needs argparse",
  ],
  ["missing --paths value", ["--paths"], "launch --paths needs a path"],
  [
    "--paths before flag",
    ["--paths", "--now", "2026-11-26T12:00:00Z"],
    "launch --paths needs a path",
  ],
  ["empty --paths=", ["--paths="], "flag value needs argparse"],
  ["--ledger flag (deferred to PR B)", ["--ledger", "custom.jsonl"], "flag needs argparse"],
  ["--ledger attached (deferred to PR B)", ["--ledger=custom.jsonl"], "flag needs argparse"],
  [
    "--ledger beside --now (deferred to PR B)",
    ["--ledger", "custom.jsonl", "--now", "2026-11-26T12:00:00Z"],
    "flag needs argparse",
  ],
  ["--repo flag (unsupported by Python launch)", ["--repo", "orchard"], "flag needs argparse"],
  ["--repo=flag (unsupported by Python launch)", ["--repo=orchard"], "flag needs argparse"],
] as const) {
  await test(`defers cleanly with zero writes: ${label}`, (t) => {
    const ctx = box(t);
    const res = runLaunch(["task.launch.yaml", ...extra], ctx);
    assert.deepEqual(res, { status: "defer", reason: expectedReason });
    assertNoWrites(ctx, [join(ctx.cwd, "custom.jsonl")]);
  });
}

for (const [label, args] of [
  ["launch -- --paths task.launch.yaml", ["--", "--paths", "task.launch.yaml"]],
  ["launch --paths a -- --paths b", ["--paths", "a", "--", "--paths", "b"]],
] as const) {
  await test(`R1: defers cleanly with zero writes: ${label}`, (t) => {
    const ctx = box(t);
    assert.deepEqual(runLaunch(args, ctx), {
      status: "defer",
      reason: "positional needs argparse",
    });
    assertNoWrites(ctx);
  });
}

for (const args of [
  ["task.launch.yaml", "--repo", "orchard"],
  ["task.launch.yaml", "--repo=orchard"],
] as const) {
  await test(`Python rejects ${args.slice(1).join(" ")} on launch with exit 2`, (t) => {
    const ctx = box(t);
    const py = runPy(ctx.cwd, ctx.env, args);
    assert.equal(py.status, 2);
    assert.ok(py.stderr.includes("unrecognized arguments: --repo"), py.stderr);
    assertNoWrites(ctx);
  });
}

await test("F6: real CLI launch --now answers natively with stub python exiting 97", (t) => {
  const ctx = box(t);
  const args = ["task.launch.yaml", "--now", "2026-11-26T12:34:56Z"];
  const py = runPy(ctx.cwd, ctx.env, args);
  assert.equal(py.status, 0, py.stdout + py.stderr);
  const expectedPayload = readFileSync(ctx.payload, "utf8");
  rmSync(ctx.payload, { force: true });

  const bin = join(ctx.cwd, "bin");
  mkdirSync(bin);
  const stub = join(bin, "python3");
  writeFileSync(stub, "#!/bin/sh\nexit 97\n");
  chmodSync(stub, 0o755);

  const env = {
    ...ctx.env,
    PATH: `${bin}:${ctx.env.PATH ?? ""}`,
    AO_ALLOW_PYTHON: "0",
    AO_ENGINE: "ts",
  };
  const cli = spawnSync(process.execPath, [ENGINE_CLI, "launch", ...args], {
    cwd: ctx.cwd,
    env,
    encoding: "utf8",
  });
  assert.equal(cli.status, py.status, cli.stdout + cli.stderr);
  assert.equal(cli.stdout, py.stdout);
  assert.equal(cli.stderr, py.stderr);
  assert.equal(readFileSync(ctx.payload, "utf8"), expectedPayload);
  assert.equal(existsSync(ctx.defaultLedger), false);
});
