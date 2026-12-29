import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { Deferral } from "../shared/result.ts";
import { nodePreflightFacts } from "./node-facts.ts";

const root = resolve(import.meta.dirname, "../../../..");
const script = `import json,sys
sys.path.insert(0, sys.argv[1] + '/skills/agent-orchestration/scripts')
import orch
catalog = orch.load_catalog_with_local(sys.argv[3], sys.argv[4]) if len(sys.argv) > 3 else None
p=orch._load_repo_policy(sys.argv[2], catalog=catalog, check_fs=False, base_tip='HEAD')
print(json.dumps(dict(parsed=p['parsed'], errors=p['errors'], warnings=p['warnings'])))`;

function compare(lines: string, models?: "valid" | "invalid" | "warning"): void {
  const dir = mkdtempSync(join(tmpdir(), "tip-policy-"));
  try {
    writeFileSync(join(dir, "AGENTS.md"), `## Orchestration\n${lines}\n`);
    if (models === "warning") {
      mkdirSync(join(dir, ".agents"));
      writeFileSync(join(dir, ".agents", "orchestration.md"), lines + "\n");
    }
    for (const args of [
      ["init", "-q"],
      ["add", "."],
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "policy"],
    ]) {
      const git = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      assert.equal(git.status, 0, git.stderr);
    }
    const catalogPath = join(dir, "catalog.yaml");
    const assetsPath = join(dir, "assets.yaml");
    writeFileSync(
      catalogPath,
      "models: [{id: demo, family: anthropic}, {id: second, family: openai}]",
    );
    const catalog = models === undefined ? [] : [catalogPath, assetsPath];
    const py = spawnSync("python3", ["-c", script, root, dir, ...catalog], {
      encoding: "utf8",
      env: { ...process.env, AO_ENGINE: "python" },
    });
    assert.equal(py.status, 0, py.stderr);
    const facts = nodePreflightFacts(
      { env: process.env, cwd: dir, out: () => {} },
      {
        repoDir: dir,
        assets: new Map(),
        emit: () => {},
        ledgerPath: join(dir, "ledger"),
        ...(models === undefined ? {} : { catalog: { catalogPath, assetsPath } }),
      },
    );
    const expected = JSON.parse(py.stdout) as {
      parsed: unknown;
      errors: string[];
      warnings: string[];
    };
    if (models === "invalid" || models === "warning") {
      assert.ok((models === "invalid" ? expected.errors : expected.warnings).length > 0, py.stdout);
      assert.throws(() => facts.identityPolicy("HEAD"), Deferral);
    } else assert.deepEqual(facts.identityPolicy("HEAD"), expected.parsed);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void test("tip policy retains Python values for retro and priority fields", () => {
  compare(
    '- Retro lanes: {"default":"reviewed-pr",".github/workflows/**":"owner-decision"}\n- Retro land: `orch.py land-check --ref ITEM --risk LEVEL`\n- Retro: {"max_groups_per_day":8}\n- Priority: {"default_reach":"skill"}',
  );
  compare('- Retro lanes: {"default":"direct"}');
  compare("- Retro land: literal unvalidated without lanes");
  compare('- Retro: {"gate_manual_clear_ratio":0.5,"gate_min_resolved":2}');
  compare('- Priority: {"enabled":true}');
  compare(
    '- Retro lanes: {}\n- Retro land: echo ok\n- Retro: {}\n- Priority: {"enabled":false,"default_reach":"repo"}',
  );
});

void test("invalid and uncertain fields defer rather than accepting invalid policy", () => {
  for (const line of [
    "- Retro lanes: nope",
    '- Retro lanes: {"[":"direct"}',
    '- Retro lanes: {"default":"wrong"}',
    "- Retro lanes: {}\n- Retro land: `unterminated",
    '- Retro: {"max_groups_per_day":0}',
    "- Retro: []",
    '- Priority: {"enabled":"yes"}',
    "- Priority: []",
  ]) {
    assert.throws(() => compare(line), Deferral);
  }
});

void test("the repository policy shape matches Python at the committed tip", () => {
  compare(readFileSync(join(root, ".agents/orchestration.md"), "utf8"));
});

void test("retro lane named __proto__ survives parsing", () => {
  compare('- Retro lanes: {"__proto__":"direct","constructor":"reviewed-pr"}');
});

void test("typed tip Models matches Python with both arrows and unchecked note links", () => {
  compare(
    "- Models: interface → family:Anthropic (details (nested; note)); automation -> family:openai ([guide](absent.md))",
    "valid",
  );
});

for (const raw of [
  "→ family:anthropic",
  "interface → family:anthropic stray",
  "describe models in prose",
  "interface → family:unknown",
]) {
  void test(`tip Models defers Python's diagnostic for ${raw}`, () => {
    compare("- Models: " + raw, "invalid");
  });
}

void test("tip Models defers when Python warns about competing policy files", () => {
  compare("- Models: interface → family:anthropic", "warning");
});

void test("tip Surface matches Python for valid options, boundaries, and combined fields", () => {
  compare(
    '- Surface: {"delegate_high_risk":true,"orchestrator_min_phases":2,"orchestrator_min_children":5,"orchestrator_min_hours":3,"orchestrator_on_stacked":false,"orchestrator_on_other_repo":true,"orchestrator_on_owner_steers":false}',
  );
  compare("- Surface: {}");
  compare('- Surface: {"orchestrator_min_phases":1,"orchestrator_min_children":2147483647}');
  compare('- Surface: {"delegate_high_risk":false,"delegate_high_risk":true}');
  compare(
    '- Surface: {"delegate_high_risk":true,"orchestrator_min_phases":4}\n- High risk: src/**\n- Land: squash merge\n- Models: interface → family:anthropic',
    "valid",
  );
});

void test("tip Surface reads .agents/orchestration.md natively under AO_ALLOW_PYTHON=0", () => {
  const dir = mkdtempSync(join(tmpdir(), "tip-surface-native-"));
  try {
    mkdirSync(join(dir, ".agents"));
    const lines = '- Surface: {"delegate_high_risk":true,"orchestrator_min_hours":2}\n';
    writeFileSync(join(dir, ".agents", "orchestration.md"), `## Orchestration\n${lines}`);
    for (const args of [
      ["init", "-q"],
      ["add", "."],
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "policy"],
    ]) {
      const git = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      assert.equal(git.status, 0, git.stderr);
    }
    const env = { ...process.env, AO_ALLOW_PYTHON: "0" };
    const py = spawnSync("python3", ["-c", script, root, dir], {
      encoding: "utf8",
      env: { ...process.env, AO_ENGINE: "python" },
    });
    assert.equal(py.status, 0, py.stderr);
    const expected = JSON.parse(py.stdout) as { parsed: unknown };
    const facts = nodePreflightFacts(
      { env, cwd: dir, out: () => {} },
      { repoDir: dir, assets: new Map(), emit: () => {}, ledgerPath: join(dir, "ledger") },
    );
    assert.deepEqual(facts.identityPolicy("HEAD"), expected.parsed);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("tip Surface defers invalid, malformed, and unknown-key values", () => {
  for (const raw of [
    '{"orchestrator_min_phases":0}',
    '{"orchestrator_min_phases":-1}',
    '{"orchestrator_min_phases":2147483648}',
    '{"orchestrator_min_phases":3.0}',
    '{"orchestrator_min_phases":true}',
    '{"delegate_high_risk":"yes"}',
    '{"delegate_high_risk":1}',
    "[]",
    "{bad",
    '{"unknown_option":true}',
  ]) {
    assert.throws(() => compare(`- Surface: ${raw}`), Deferral, raw);
  }
});

void test("Retro land preserves shlex quoting, substitutions and literal spaces", () => {
  compare('- Retro lanes: {}\n- Retro land: `  run --label "two words" "$HEAD" && echo ok  `');
  compare("- Retro lanes: {}\n- Retro land: ./check --name='café'");
  for (const command of ["'' arg", "run 'bad", "echo `invalid`"])
    compare("- Retro lanes: {}\n- Retro land: " + command, "invalid");
});
