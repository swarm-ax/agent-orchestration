import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { Deferral } from "../shared/result.ts";
import { nodePreflightFacts } from "./node-facts.ts";

const root = resolve(import.meta.dirname, "../../../..");
const script = `import json,sys
sys.path.insert(0, sys.argv[1] + '/skills/agent-orchestration/scripts')
import orch
p=orch._load_repo_policy(sys.argv[2], check_fs=False, base_tip='HEAD')
print(json.dumps(p['parsed']))`;

function compare(lines: string): void {
  const dir = mkdtempSync(join(tmpdir(), "tip-policy-"));
  try {
    writeFileSync(join(dir, "AGENTS.md"), `## Orchestration\n${lines}\n`);
    for (const args of [
      ["init", "-q"],
      ["add", "AGENTS.md"],
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "policy"],
    ]) {
      const git = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      assert.equal(git.status, 0, git.stderr);
    }
    const py = spawnSync("python3", ["-c", script, root, dir], {
      encoding: "utf8",
      env: { ...process.env, AO_ENGINE: "python" },
    });
    assert.equal(py.status, 0, py.stderr);
    const facts = nodePreflightFacts(
      { env: process.env, cwd: dir, out: () => {} },
      { repoDir: dir, assets: new Map(), emit: () => {}, ledgerPath: join(dir, "ledger") },
    );
    assert.deepEqual(facts.identityPolicy("HEAD"), JSON.parse(py.stdout));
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
  assert.throws(() => compare('- Retro lanes: {"__proto__":"direct"}'), Deferral);
});
