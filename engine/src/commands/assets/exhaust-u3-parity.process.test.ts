// Differential parity tests for #3235 (exhaust / admit.ts Measure A U3 redesign).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { resetWrite } from "../../slice-router/wrote.ts";
import { admitAssetsMapping, resolvePoolId } from "./entry.ts";
import { exhaustReader } from "./exhaust-assets.ts";
import { runExhaust } from "./exhaust.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const ORCH_PY = join(REPO_ROOT, "skills/agent-orchestration/scripts/orch.py");
const SKILL_MD = join(REPO_ROOT, "skills/agent-orchestration/SKILL.md");
const SKILL_VERSION =
  readFileSync(SKILL_MD, "utf8")
    .split("\n")
    .find((line) => line.startsWith('  version: "'))
    ?.slice('  version: "'.length)
    .replace('"', "") ?? "";
const CATALOG = [
  "models:",
  "  - id: engine-a",
  "    family: family-a",
  "    tier: T2",
  "    rating: 100",
  "    providers: [pool-a, pool-shared]",
  "",
].join("\n");
const NOW = "2026-12-25T10:00:00+00:00";
const HOST_ID = "0123456789abcdef0123456789abcdef";

function withTemp(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-exhaust-u3-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeHome(dir: string): { assets: string; ledger: string; cat: string } {
  const st = join(dir, ".local", "state", "agent-orchestration");
  mkdirSync(st, { recursive: true });
  writeFileSync(join(st, "host-id"), `${HOST_ID}\n`, "utf8");
  const cat = join(dir, "catalog.yaml");
  writeFileSync(cat, CATALOG, "utf8");
  return {
    assets: join(dir, "assets.yaml"),
    ledger: join(dir, "ledger.jsonl"),
    cat,
  };
}

function baseEnv(dir: string, assets: string, extra: Record<string, string | undefined> = {}) {
  return {
    HOME: dir,
    XDG_STATE_HOME: join(dir, ".local", "state"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: HOST_ID,
    TZ: "UTC",
    PATH: process.env.PATH ?? "",
    ...extra,
  };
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

function assertParity(
  label: string,
  yaml: string,
  buildArgs: (cat: string) => string[],
  extraEnv: Record<string, string | undefined> = {},
  allowDefer = false,
): void {
  let pyOut = { rc: -1, stdout: "", stderr: "", assets: "", ledger: "" };
  let tsOut = { status: "", rc: -1, stdout: "", stderr: "", assets: "", ledger: "" };
  withTemp((dir) => {
    const h = makeHome(dir);
    writeFileSync(h.assets, yaml, "utf8");
    const env = baseEnv(dir, h.assets, extraEnv);
    const args = [...buildArgs(h.cat), "--assets", h.assets, "--now", NOW];
    const py = spawnSync("python3", [ORCH_PY, "exhaust", ...args], {
      cwd: dir,
      env,
      encoding: "utf8",
    });
    pyOut = {
      rc: py.status ?? -1,
      stdout: py.stdout,
      stderr: py.stderr,
      assets: readFileSync(h.assets, "utf8"),
      ledger: existsSync(h.ledger) ? readFileSync(h.ledger, "utf8") : "",
    };
  });
  withTemp((dir) => {
    const h = makeHome(dir);
    writeFileSync(h.assets, yaml, "utf8");
    const env = baseEnv(dir, h.assets, extraEnv);
    const args = [...buildArgs(h.cat), "--assets", h.assets, "--now", NOW];
    resetWrite();
    const res = runExhaust(args, {
      cwd: dir,
      assetsPath: h.assets,
      env,
      skillVersion: SKILL_VERSION,
      durable: false,
    });
    tsOut = {
      status: res.status,
      rc: res.status === "handled" ? res.exitCode : -1,
      stdout: res.status === "handled" ? res.stdout : "",
      stderr: res.status === "handled" ? res.stderr : "",
      assets: readFileSync(h.assets, "utf8"),
      ledger: existsSync(h.ledger) ? readFileSync(h.ledger, "utf8") : "",
    };
  });
  if (allowDefer && tsOut.status === "defer") {
    assert.equal(tsOut.assets, yaml, `${label}: defer must not modify assets.yaml`);
    assert.equal(tsOut.ledger, "", `${label}: defer must not write ledger.jsonl`);
    return;
  }
  assert.equal(tsOut.status, "handled", `${label}: expected handled, got ${tsOut.status}`);
  assert.equal(
    tsOut.rc,
    pyOut.rc,
    `${label}: exit code mismatch\nPY: ${pyOut.stdout}\nTS: ${tsOut.stdout}`,
  );
  assert.equal(tsOut.stdout, pyOut.stdout, `${label}: stdout mismatch`);
  assert.equal(tsOut.stderr, pyOut.stderr, `${label}: stderr mismatch`);
  assert.equal(tsOut.assets, pyOut.assets, `${label}: assets.yaml mismatch`);
  if (pyOut.ledger !== "") {
    const pyRows = pyOut.ledger
      .trim()
      .split("\n")
      .map((l) => {
        const row = JSON.parse(l) as Record<string, unknown>;
        delete row.idempotency_key;
        return row;
      });
    const tsRows = tsOut.ledger
      .trim()
      .split("\n")
      .map((l) => {
        const row = JSON.parse(l) as Record<string, unknown>;
        delete row.idempotency_key;
        return row;
      });
    assert.deepEqual(tsRows, pyRows, `${label}: ledger.jsonl mismatch`);
  } else {
    assert.equal(tsOut.ledger, "", `${label}: unexpected ledger write`);
  }
}

await test("Row 1: active harness capacity.patterns on flow-style providers matches Python", () => {
  const activeYaml = [
    "providers: [{id: pool-a}]",
    "harnesses:",
    "  t3:",
    "    preferences:",
    "      capacity:",
    "        patterns: [moonstone]",
    "",
  ].join("\n");
  assertParity(
    "active-harness-cap-overlay",
    activeYaml,
    () => ["pool-a", "moonstone", "--model", "engine-a", "--repo", "demo", "--run-id", "r1"],
    { AGENT_ORCHESTRATION_HARNESS: "t3" },
  );
  // Inactive harness overlay must NOT classify as capacity.
  const otherHarnessYaml = activeYaml.replace("  t3:", "  codex:");
  assertParity(
    "inactive-harness-cap-overlay",
    otherHarnessYaml,
    () => ["pool-a", "moonstone", "--model", "engine-a", "--repo", "demo", "--run-id", "r1b"],
    { AGENT_ORCHESTRATION_HARNESS: "t3" },
  );
});

await test("Row 2: flow-style duplicate provider IDs precede rewrite-block and capacity advice", () => {
  const dupFlow = "providers: [{id: pool-a}, {id: POOL-A}]\n";
  assertParity("flow-dup-quota", dupFlow, () => [
    "pool-a",
    "Try again in 2 hours",
    "--repo",
    "demo",
    "--run-id",
    "r2a",
  ]);
  assertParity("flow-dup-capacity", dupFlow, () => [
    "pool-a",
    "Model is at capacity",
    "--model",
    "engine-a",
    "--repo",
    "demo",
    "--run-id",
    "r2b",
  ]);
  assertParity("flow-dup-other-provider", dupFlow, () => [
    "pool-b",
    "Try again in 2 hours",
    "--repo",
    "demo",
    "--run-id",
    "r2c",
  ]);
});

await test("Row 3: malformed provider rows defer cleanly without catch-all rc=1 refusals", () => {
  for (const [label, yaml] of [
    ["int-id", "providers:\n  - id: 42\n"],
    ["missing-id", "providers:\n  - status: ok\n"],
    ["mapping-providers", "providers:\n  foo: bar\n"],
  ] as const) {
    assertParity(
      label,
      yaml,
      () => ["pool-a", "Try again in 2 hours", "--repo", "demo", "--run-id", `r3-${label}`],
      {},
      true,
    );
  }
  // A malformed row before a real duplicate must still report the duplicate (rc=1).
  assertParity(
    "int-id-before-duplicate",
    "providers:\n  - id: 42\n  - id: pool-a\n  - id: POOL-A\n",
    () => ["pool-a", "Try again in 2 hours", "--repo", "demo", "--run-id", "r3-dup"],
  );
});

await test("Row 5: stable harnesses.t3.preferences.relative_reset_lag_minutes records exhaustion natively", () => {
  const yaml = [
    "providers:",
    "  - id: pool-a",
    "    status: ok",
    "harnesses:",
    "  t3:",
    "    preferences:",
    "      relative_reset_lag_minutes: 1",
    "",
  ].join("\n");
  assertParity(
    "stable-harness-relative-lag",
    yaml,
    () => ["pool-a", "resets in 2h", "--repo", "demo", "--run-id", "r5"],
    { AGENT_ORCHESTRATION_HARNESS: "t3" },
  );
});

await test("Row 6: duplicate IDs match Python repr() single-quoting rules", () => {
  assertParity("dup-backslash", "providers:\n  - id: 'PATH\\POOL'\n  - id: 'PATH\\pool'\n", () => [
    "pool-a",
    "Try again in 2 hours",
    "--repo",
    "demo",
    "--run-id",
    "r6a",
  ]);
  assertParity("dup-unicode", "providers:\n  - id: 'café'\n  - id: 'CAFÉ'\n", () => [
    "pool-a",
    "Try again in 2 hours",
    "--repo",
    "demo",
    "--run-id",
    "r6b",
  ]);
  assertParity("dup-space", "providers:\n  - id: pool a\n  - id: POOL A\n", () => [
    "POOL A",
    "Try again in 2 hours",
    "--repo",
    "demo",
    "--run-id",
    "r6c",
  ]);
  assertParity("dup-apostrophe", 'providers:\n  - id: "pool\'s"\n  - id: "POOL\'S"\n', () => [
    "pool-a",
    "Try again in 2 hours",
    "--repo",
    "demo",
    "--run-id",
    "r6d",
  ]);
  assertParity("dup-both-quotes", "providers:\n  - id: 'pool''\"a'\n  - id: 'POOL''\"A'\n", () => [
    "pool-a",
    "Try again in 2 hours",
    "--repo",
    "demo",
    "--run-id",
    "r6e",
  ]);
  assertParity(
    "dup-with-aliases",
    "providers:\n  - id: 'café'\n    aliases: [cx]\n  - id: 'CAFÉ'\n",
    () => ["pool-a", "Try again in 2 hours", "--repo", "demo", "--run-id", "r6f"],
  );
});

await test("Row 7: providers: [] converts empty list and records exhaustion natively", () => {
  assertParity("empty-providers-list", "providers: []\n", () => [
    "pool-a",
    "Try again in 2 hours",
    "--repo",
    "demo",
    "--run-id",
    "r7a",
  ]);
  assertParity("empty-providers-comment", "providers: [] # comment\n", () => [
    "pool-a",
    "Try again in 2 hours",
    "--repo",
    "demo",
    "--run-id",
    "r7b",
  ]);
});

await test("reused #3233 U3 fixtures: case-variant write, duplicate with --available, flow aliases, and repo derivation", () => {
  const dupYaml =
    "providers:\n  - id: pool-a\n  - id: Pool-A\n    status: exhausted\n    exhausted_until: 2026-11-22T00:00:00Z\n";
  assertParity("u3-dup-select", dupYaml, (cat) => [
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
    "--run-id",
    "u3a",
  ]);
  assertParity("u3-case-variant-write", "providers:\n  - id: pool-a\n    status: ok\n", (cat) => [
    "POOL-A",
    "Try again in 2 hours",
    "--model",
    "engine-a",
    "--catalog",
    cat,
    "--repo",
    "demo",
    "--run-id",
    "u3b",
  ]);
  for (const [label, yaml] of [
    [
      "u3-flow-alias-entry",
      "providers:\n  - {id: pool-shared, aliases: {direct: [route-direct]}}\n",
    ],
    ["u3-flow-alias-list", "providers: [{id: pool-shared, aliases: {direct: [route-direct]}}]\n"],
  ] as const) {
    assertParity(
      label,
      yaml,
      () => ["route-direct", "Try again in 2 hours", "--run-id", `u3-${label}`],
      { AGENT_ORCHESTRATION_HARNESS: "direct" },
    );
  }
});

await test("admitAssetsMapping keeps deferring harnesses overlays for non-exhaust callers", () => {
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

  assert.throws(() => admitAssetsMapping(yaml), { message: "harnesses overlay" });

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
});

await test("exhaust repo derivation works without --repo after #3192 (log-repo.ts)", () => {
  withTemp((dir) => {
    const repoDir = join(dir, "derived-repo");
    mkdirSync(repoDir, { recursive: true });
    const init = spawnSync("git", ["init", "-q"], { cwd: repoDir, encoding: "utf8" });
    assert.equal(init.status, 0, init.stderr);
    const remote = spawnSync(
      "git",
      ["remote", "add", "origin", "https://github.com/example/derived-repo.git"],
      { cwd: repoDir, encoding: "utf8" },
    );
    assert.equal(remote.status, 0, remote.stderr);
    const h = makeHome(dir);
    const yaml = "providers:\n  - id: pool-a\n    status: ok\n";
    writeFileSync(h.assets, yaml, "utf8");
    const env = baseEnv(dir, h.assets);
    const args = [
      "pool-a",
      "resets in 2h",
      "--run-id",
      "repo-u3",
      "--assets",
      h.assets,
      "--now",
      NOW,
    ];
    const py = spawnSync("python3", [ORCH_PY, "exhaust", ...args], {
      cwd: repoDir,
      env,
      encoding: "utf8",
    });
    const pyLedger = JSON.parse(readFileSync(h.ledger, "utf8").trim()) as Record<string, unknown>;
    rmSync(h.ledger);
    writeFileSync(h.assets, yaml, "utf8");
    resetWrite();
    const ts = runExhaust(args, {
      cwd: repoDir,
      assetsPath: h.assets,
      env,
      skillVersion: SKILL_VERSION,
      durable: false,
    });
    assert.equal(ts.status, "handled");
    assert.equal(ts.exitCode, py.status ?? -1);
    assert.equal(ts.stdout, py.stdout);
    const tsLedger = JSON.parse(readFileSync(h.ledger, "utf8").trim()) as Record<string, unknown>;
    assert.equal(tsLedger.repo, "derived-repo");
    assert.equal(tsLedger.repo, pyLedger.repo);
  });
});
