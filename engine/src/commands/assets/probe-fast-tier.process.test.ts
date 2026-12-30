import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runProbeCommand } from "./probe.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const ORCH = join(REPO, "skills/agent-orchestration/scripts/orch.py");
const FIXTURE = join(REPO, "tests/fixtures/agy-usage-sample.json");
const NOW = "2026-11-20T21:00:00Z";

function makeTemp(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "probe-fast-tier-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function runPython(args: string[], cwd: string, env: Record<string, string>) {
  const r = spawnSync("python3", ["-I", "-B", ORCH, "probe", ...args], {
    cwd,
    env,
    encoding: "utf8",
  });
  assert.equal(r.error, undefined, String(r.error));
  return r;
}

void test("expired approved_fast default matches Python oracle before and after restore", (t) => {
  const pyDir = makeTemp(t);
  const tsDir = makeTemp(t);

  for (const dir of [pyDir, tsDir]) {
    writeFileSync(join(dir, "config.toml"), 'service_tier = "priority"\n', "utf8");
    writeFileSync(
      join(dir, "assets.yaml"),
      [
        "preferences:",
        "  ledger: {usage_enabled: true}",
        `  approved_fast: [{target: pool-a, until: ${NOW}}]`,
        "providers:",
        "  - id: pool-a",
        `    probe: {kind: codex, codex_home: ${dir}}`,
        "",
      ].join("\n"),
      { encoding: "utf8", mode: 0o600 },
    );
  }

  const pyArgs = ["--provider", "pool-a", "--assets", join(pyDir, "assets.yaml"), "--now", NOW];
  const tsArgs = ["--provider", "pool-a", "--assets", join(tsDir, "assets.yaml"), "--now", NOW];
  const pyEnv = { HOME: pyDir, PATH: "/usr/bin:/bin" };
  const tsEnv = { HOME: tsDir, PATH: "/usr/bin:/bin" };

  // Run 1: priority active -> preserve expired grant and print restore action.
  const py1 = runPython(pyArgs, pyDir, pyEnv);
  const ts1 = runProbeCommand(tsArgs, { cwd: tsDir, home: tsDir, env: tsEnv, hasAgy: () => false });
  assert.equal(ts1.status, "handled");
  assert.equal(ts1.exitCode, py1.status);
  assert.equal(ts1.stdout.replaceAll(tsDir, "<DIR>"), py1.stdout.replaceAll(pyDir, "<DIR>"));
  assert.equal(ts1.stderr, py1.stderr);
  assert.equal(
    readFileSync(join(tsDir, "assets.yaml"), "utf8").replaceAll(tsDir, "<DIR>"),
    readFileSync(join(pyDir, "assets.yaml"), "utf8").replaceAll(pyDir, "<DIR>"),
  );
  assert.equal(readFileSync(join(tsDir, "config.toml"), "utf8"), 'service_tier = "priority"\n');

  // Run 2: restored to default -> prune expired approval to [].
  writeFileSync(join(pyDir, "config.toml"), 'service_tier = "default"\n', "utf8");
  writeFileSync(join(tsDir, "config.toml"), 'service_tier = "default"\n', "utf8");
  const py2 = runPython(pyArgs, pyDir, pyEnv);
  const ts2 = runProbeCommand(tsArgs, { cwd: tsDir, home: tsDir, env: tsEnv, hasAgy: () => false });
  assert.equal(ts2.status, "handled");
  assert.equal(ts2.exitCode, py2.status);
  assert.equal(ts2.stdout.replaceAll(tsDir, "<DIR>"), py2.stdout.replaceAll(pyDir, "<DIR>"));
  assert.equal(ts2.stderr, py2.stderr);
  assert.equal(
    readFileSync(join(tsDir, "assets.yaml"), "utf8").replaceAll(tsDir, "<DIR>"),
    readFileSync(join(pyDir, "assets.yaml"), "utf8").replaceAll(pyDir, "<DIR>"),
  );
  assert.ok(readFileSync(join(tsDir, "assets.yaml"), "utf8").includes("approved_fast: []"));
});

void test("case-variant probe with --catalog writes canonical provider id", (t) => {
  const dir = makeTemp(t);
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, unknown>;
  const catalog = join(dir, "catalog.yaml");
  writeFileSync(catalog, "version: 1\nmodels:\n  - {id: gemini-4-neon, aliases: []}\n", "utf8");

  for (const selector of [
    ["--provider", "Antigravity"],
    ["--available", "Antigravity:gemini-4-neon"],
  ]) {
    const assets = join(dir, "assets.yaml");
    writeFileSync(assets, "providers:\n  - id: antigravity\n    probe: {kind: antigravity}\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    const result = runProbeCommand(
      [...selector, "--catalog", catalog, "--assets", assets, "--now", NOW],
      {
        cwd: dir,
        home: dir,
        env: { HOME: dir, PATH: "/usr/bin:/bin" },
        hasAgy: () => false,
        samplers: {
          antigravity: () => ({ ok: true, result: { groups: [], ...fixture } }),
        },
      },
    );
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 0);
    const updated = readFileSync(assets, "utf8");
    assert.equal(updated.split("  - id:").length - 1, 1);
    assert.ok(updated.includes("  - id: antigravity"));
  }
});
