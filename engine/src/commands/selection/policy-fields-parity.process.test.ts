import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { dispatchPolicyField, highRiskItems } from "./policy-fields.ts";

const root = new URL("../../../../", import.meta.url).pathname;
const cli = join(root, "engine/src/cli.ts");
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");

function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (at: string, prefix: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true }).toSorted((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(at, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else out.push(`${rel}:${readFileSync(full, "utf8")}`);
    }
  };
  walk(dir, "");
  return out;
}

const CASES: readonly [string, string][] = [
  ["Board default_repo valid", '- Board: {"default_repo":"acme/widgets"}\n'],
  ["Board default_repo null", '- Board: {"default_repo":null}\n'],
  ["Board default_repo dot-dot", '- Board: {"default_repo":"acme/.."}\n'],
  ["Board state_prefixes valid", '- Board: {"state_prefixes":{"pending":["Queued-next"]}}\n'],
  ["Board state_prefixes duplicate", '- Board: {"state_prefixes":{"pending":["done"]}}\n'],
  [
    "Board state_prefixes Latin-1 uppercase",
    '- Board: {"state_prefixes":{"pending":["Última"]}}\n',
  ],
  ["Board state_prefixes Latin-1 lowercase", '- Board: {"state_prefixes":{"pending":["éa"]}}\n'],
  [
    "Review-options full valid",
    '- Review-options: {"auto_activating_exclude":["docs/**"],"hygiene_paths":["tests/**"],"cross_family_high_risk":"strict","by_harness":{"codex":{"cross_family_high_risk":true}}}\n',
  ],
  [
    "Review-options by_harness unknown key",
    '- Review-options: {"by_harness":{"codex":{"cross_family_high_risk":true,"extra":1}}}\n',
  ],
  [
    "Review-options by_harness only unknown key",
    '- Review-options: {"by_harness":{"codex":{"extra":1}}}\n',
  ],
  [
    "Priority skill_reach and thresholds valid",
    '- Priority: {"skill_reach":3,"thresholds":{"P0":0.5,"P1":2}}\n',
  ],
  ["Priority skill_reach invalid", '- Priority: {"skill_reach":1}\n'],
  [
    "Retro full options valid",
    '- Retro: {"advise_on_land":true,"advise_on_item_done":false,"min_gap_hours":0,"bypass_severity":"high","reservation_hours":2,"hold_dedupe_minutes":15}\n',
  ],
  ["Retro bypass_severity invalid", '- Retro: {"bypass_severity":"urgent"}\n'],
];

for (const [name, field] of CASES)
  void test(`policy parity: ${name}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "policy-fields-parity-"));
    try {
      const assets = join(dir, "assets.yaml");
      writeFileSync(assets, "version: 1\n");
      mkdirSync(join(dir, ".agents"));
      writeFileSync(join(dir, ".agents/orchestration.md"), field);
      const env = {
        ...process.env,
        HOME: dir,
        LANG: "C.UTF-8",
        AO_LEDGER_CACHE: "0",
      };
      const before = snapshot(dir);
      const py = spawnSync("python3", [orch, "policy", "--check", "--assets", assets], {
        cwd: dir,
        env: { ...env, AO_ENGINE: "python", AO_NATIVE: "0", AO_OFFLINE: "1" },
        encoding: "utf8",
      });
      const afterPy = snapshot(dir);
      const ts = spawnSync(process.execPath, [cli, "policy", "--check", "--assets", assets], {
        cwd: dir,
        env: { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
        encoding: "utf8",
      });
      const afterTs = snapshot(dir);
      assert.deepEqual(afterPy, before, "python wrote unexpected state");
      assert.deepEqual(afterTs, before, "ts wrote unexpected state");
      assert.equal(ts.status, py.status, `exit mismatch\nts: ${ts.stderr}\npy: ${py.stderr}`);
      assert.equal(ts.stdout, py.stdout, "stdout mismatch");
      assert.equal(ts.stderr, py.stderr, "stderr mismatch");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

void test("Review-options by_harness __proto__ is not dropped and matches Python exit 1", () => {
  const dir = mkdtempSync(join(tmpdir(), "policy-fields-proto-"));
  try {
    const assets = join(dir, "assets.yaml");
    writeFileSync(assets, "version: 1\n");
    mkdirSync(join(dir, ".agents"));
    writeFileSync(
      join(dir, ".agents/orchestration.md"),
      '- Review-options: {"by_harness":{"__proto__":5}}\n',
    );
    const env = { ...process.env, HOME: dir, LANG: "C.UTF-8", AO_LEDGER_CACHE: "0" };
    const py = spawnSync("python3", [orch, "policy", "--check", "--assets", assets], {
      cwd: dir,
      env: { ...env, AO_ENGINE: "python", AO_NATIVE: "0", AO_OFFLINE: "1" },
      encoding: "utf8",
    });
    const ts = spawnSync(process.execPath, [cli, "policy", "--check", "--assets", assets], {
      cwd: dir,
      env: { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
      encoding: "utf8",
    });
    assert.equal(py.status, 1);
    assert.equal(ts.status, 1);
    assert.ok(
      ts.stderr.includes("error: strict policy options"),
      `unexpected stderr: ${ts.stderr}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("highRiskItems and dispatchPolicyField accept safe character classes with ._-", () => {
  const value = "src/[a-z0-9_-].ts; lib/[._]*.py";
  assert.deepEqual(highRiskItems(value, "."), [
    ["glob", "src/[a-z0-9_-].ts"],
    ["glob", "lib/[._]*.py"],
  ]);
  assert.deepEqual(dispatchPolicyField("High risk", value, "."), { errors: [] });
});

for (const word of ["Última", "éa"])
  for (const mode of [["--check"], [], ["--full"]] as const)
    void test(`Board state_prefixes Latin-1 ${word} matches Python for policy ${mode.join(" ") || "(default)"}`, () => {
      const dir = mkdtempSync(join(tmpdir(), "policy-fields-latin1-"));
      try {
        const assets = join(dir, "assets.yaml");
        writeFileSync(assets, "version: 1\n");
        mkdirSync(join(dir, ".agents"));
        writeFileSync(
          join(dir, ".agents/orchestration.md"),
          `- Board: {"state_prefixes":{"pending":["${word}"]}}\n`,
        );
        const env = { ...process.env, HOME: dir, LANG: "C.UTF-8", AO_LEDGER_CACHE: "0" };
        const py = spawnSync("python3", [orch, "policy", ...mode, "--assets", assets], {
          cwd: dir,
          env: { ...env, AO_ENGINE: "python", AO_NATIVE: "0", AO_OFFLINE: "1" },
          encoding: "utf8",
        });
        const ts = spawnSync(process.execPath, [cli, "policy", ...mode, "--assets", assets], {
          cwd: dir,
          env: { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
          encoding: "utf8",
        });
        assert.equal(ts.status, 0);
        assert.equal(ts.status, py.status, `exit mismatch\nts: ${ts.stderr}\npy: ${py.stderr}`);
        assert.equal(ts.stdout, py.stdout, "stdout mismatch");
        assert.equal(ts.stderr, py.stderr, "stderr mismatch");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
