// Differential parity tests for the Measure A U3 exhaust cases (#3233).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { deferralReason } from "../shared/result.ts";
import { admitAssetsMapping } from "./admit.ts";
import { exhaustReader, resolvePoolId } from "./exhaust-assets.ts";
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

function poolOf(
  assets: ReadonlyMap<string, unknown>,
  id: string,
): ReadonlyMap<string, unknown> | undefined {
  const rows = assets.get("providers");
  if (!Array.isArray(rows)) return undefined;
  return rows.find(
    (row): row is ReadonlyMap<string, unknown> => row instanceof Map && row.get("id") === id,
  );
}

await test("duplicate canonical provider ID fails closed with Python parity (including spaces)", () => {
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
  assertParity(
    "duplicate-provider-id-space",
    "providers:\n  - id: pool a\n  - id: POOL A\n",
    () => ["POOL A", "Try again in 2 hours", "--repo", "demo"],
  );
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

await test("R1: flow providers with capacity message defers instead of refusing", () => {
  withTemp((dir) => {
    const yaml = "providers: [{id: pool-a}]\n";
    const ap = join(dir, "assets.yaml");
    writeFileSync(ap, yaml, "utf8");
    const res = runExhaust(
      [
        "pool-a",
        "Model is at capacity",
        "--model",
        "engine-a",
        "--repo",
        "demo",
        "--assets",
        ap,
        "--now",
        NOW,
      ],
      {
        cwd: dir,
        assetsPath: ap,
        env: { HOME: dir, PATH: process.env.PATH ?? "" },
        skillVersion: SKILL_VERSION,
      },
    );
    assert.equal(res.status, "defer", JSON.stringify(res));
    assert.equal(readFileSync(ap, "utf8"), yaml);
  });
});

await test("R2: malformed provider rows defer instead of hitting a layout catch-all refusal", () => {
  for (const [label, yaml] of [
    ["int-id", "providers:\n  - id: 42\n"],
    ["missing-id", "providers:\n  - status: ok\n"],
  ] as const) {
    withTemp((dir) => {
      const ap = join(dir, "assets.yaml");
      writeFileSync(ap, yaml, "utf8");
      const res = runExhaust(
        ["pool-a", "Try again in 2 hours", "--repo", "demo", "--assets", ap, "--now", NOW],
        {
          cwd: dir,
          assetsPath: ap,
          env: { HOME: dir, PATH: process.env.PATH ?? "" },
          skillVersion: SKILL_VERSION,
        },
      );
      assert.equal(res.status, "defer", `${label}: ${JSON.stringify(res)}`);
      assert.equal(readFileSync(ap, "utf8"), yaml);
    });
  }
});

await test("F2: exhaustReader applies active harnesses overlays while admitAssetsMapping keeps deferring", () => {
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

  const lines = yaml.split("\n");
  const direct = exhaustReader({ AGENT_ORCHESTRATION_HARNESS: "direct" }, false)(lines);
  assert.equal(resolvePoolId(direct, "route-direct"), "pool-shared");
  assert.equal(resolvePoolId(direct, "route-hidden"), "pool-hidden");
  assert.equal(poolOf(direct, "pool-shared")?.get("service_tier"), "fast-when-approved");
  assert.equal(
    (direct.get("preferences") as ReadonlyMap<string, unknown> | undefined)?.get("owner_language"),
    "es",
  );

  const gateway = exhaustReader({ AGENT_ORCHESTRATION_HARNESS: "gateway" }, false)(lines);
  assert.equal(resolvePoolId(gateway, "route-gateway"), "pool-shared");
  assert.equal(poolOf(gateway, "pool-shared")?.get("service_tier"), "default");

  const unscoped = exhaustReader({}, false)(lines);
  assert.equal(resolvePoolId(unscoped, "route-direct"), "pool-shared");
  assert.equal(resolvePoolId(unscoped, "route-gateway"), "pool-shared");
  assert.equal(resolvePoolId(unscoped, "route-hidden"), "pool-hidden");
  assert.equal(poolOf(unscoped, "pool-shared")?.get("service_tier"), undefined);
});
