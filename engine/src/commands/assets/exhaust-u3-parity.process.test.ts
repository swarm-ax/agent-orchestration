// Differential parity tests for the Measure A U3 exhaust cases (#3204 follow-up).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { deferralReason } from "../shared/result.ts";
import { admitAssetsMapping, resolvePoolId } from "./admit.ts";
import { exhaustReader } from "./exhaust-assets.ts";
import { runExhaust } from "./exhaust.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const ORCH = join(REPO_ROOT, "skills/agent-orchestration/scripts/orch.py");
const SKILL_MD = readFileSync(join(REPO_ROOT, "skills/agent-orchestration/SKILL.md"), "utf8");
const SKILL_VERSION =
  SKILL_MD.split("\n")
    .find((line) => line.trimStart().startsWith("version:"))
    ?.split(":")[1]
    ?.trim()
    .replaceAll('"', "") ?? "";
const BASE_CATALOG = readFileSync(
  join(REPO_ROOT, "tests/fixtures/behaviour/inputs/catalog.yaml"),
  "utf8",
).replace("version: 1\n", "version: 1\nquirks: {codex: {fast_quota_multiplier: 2}}\n");
const NOW = "2026-11-20T21:00:00Z";

function withTemp(run: (dir: string, cat: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-exhaust-u3-"));
  try {
    const cat = join(dir, "catalog.yaml");
    writeFileSync(cat, BASE_CATALOG, "utf8");
    run(dir, cat);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function stripRunId(text: string): string {
  return text
    .split("\n")
    .map((line) => (line.startsWith("run-id: ") ? "run-id: <ID>" : line))
    .join("\n");
}

function runPython(dir: string, assetsPath: string, argv: readonly string[]) {
  const res = spawnSync(
    "python3",
    [ORCH, "exhaust", ...argv, "--assets", assetsPath, "--now", NOW],
    {
      cwd: dir,
      encoding: "utf8",
      env: { HOME: dir, PATH: process.env.PATH ?? "" },
    },
  );
  return {
    rc: res.status ?? -1,
    stdout: res.stdout,
    stderr: res.stderr,
    text: readFileSync(assetsPath, "utf8"),
  };
}

function runNative(dir: string, assetsPath: string, argv: readonly string[]) {
  const res = runExhaust([...argv, "--assets", assetsPath, "--now", NOW], {
    cwd: dir,
    assetsPath,
    env: { HOME: dir, PATH: process.env.PATH ?? "" },
    skillVersion: SKILL_VERSION,
  });
  assert.equal(res.status, "handled", JSON.stringify(res));
  return {
    rc: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    text: readFileSync(assetsPath, "utf8"),
  };
}

function assertParity(label: string, yaml: string, argvOf: (cat: string) => string[]): void {
  withTemp((dir, cat) => {
    const argv = argvOf(cat);
    const pyAssets = join(dir, "py-assets.yaml");
    const tsAssets = join(dir, "ts-assets.yaml");
    writeFileSync(pyAssets, yaml, "utf8");
    writeFileSync(tsAssets, yaml, "utf8");
    const py = runPython(dir, pyAssets, argv);
    const ts = runNative(dir, tsAssets, argv);
    assert.equal(ts.rc, py.rc, `${label}: exit code`);
    assert.equal(stripRunId(ts.stdout), stripRunId(py.stdout), `${label}: stdout`);
    assert.equal(ts.stderr, py.stderr, `${label}: stderr`);
    assert.equal(ts.text, py.text, `${label}: assets.yaml`);
  });
}

await test("duplicate canonical provider ID fails closed with Python parity", () => {
  const yaml =
    "providers:\n  - id: pool-a\n  - id: Pool-A\n    status: exhausted\n    exhausted_until: 2026-11-22T00:00:00Z\n";
  assertParity("duplicate-provider-id", yaml, (cat) => [
    "Pool-A",
    "Try again in 2 hours",
    "--complexity",
    "standard",
    "--risk",
    "low",
    "--available",
    "Pool-A:engine-a",
    "--catalog",
    cat,
    "--repo",
    "demo",
  ]);
});

await test("case-variant exhaust write uses canonical provider id with Python parity", () => {
  const yaml = "providers:\n  - id: pool-a\n    status: ok\n";
  assertParity("case-variant-write", yaml, (cat) => [
    "POOL-A",
    "Try again in 2 hours",
    "--model",
    "engine-a",
    "--catalog",
    cat,
    "--repo",
    "demo",
  ]);
});

await test("flow-style pool alias writes fail closed without creating a second pool", () => {
  for (const [label, yaml] of [
    ["flow-entry", "providers:\n  - {id: pool-shared, aliases: {direct: [route-direct]}}\n"],
    ["flow-list", "providers: [{id: pool-shared, aliases: {direct: [route-direct]}}]\n"],
  ] as const) {
    assertParity(label, yaml, () => ["route-direct", "Try again in 2 hours", "--repo", "demo"]);
  }
});

await test("exhaustReader admits harnesses overlay while admitAssetsMapping keeps deferring by default", () => {
  const yaml = [
    "preferences: {approved_fast: [pool-shared]}",
    "providers:",
    "  - id: pool-shared",
    "    aliases: {direct: [route-direct], gateway: [route-gateway]}",
    "    probe: {kind: codex}",
    "  - id: pool-hidden",
    "    aliases: [route-hidden]",
    "harnesses:",
    "  direct:",
    "    providers: {pool-shared: {service_tier: fast-when-approved}}",
    "    preferences: {owner_language: es}",
    "    adapters: {snapshot: t3}",
    "  gateway:",
    "    providers: {pool-shared: {service_tier: default}}",
    "",
  ].join("\n");

  let reason: string | undefined;
  try {
    admitAssetsMapping(yaml);
  } catch (err) {
    reason = deferralReason(err);
  }
  assert.equal(reason, "harnesses overlay");

  const assets = exhaustReader({}, false)(yaml.split("\n"));
  assert.equal(resolvePoolId(assets, "route-direct"), "pool-shared");
  assert.equal(resolvePoolId(assets, "route-gateway"), "pool-shared");
  assert.equal(resolvePoolId(assets, "route-hidden"), "pool-hidden");
});
