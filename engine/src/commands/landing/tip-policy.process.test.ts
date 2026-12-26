import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { nodePreflightFacts } from "./node-facts.ts";

const root = resolve(import.meta.dirname, "../../../..");
const script = `import json,sys
sys.path.insert(0, sys.argv[1] + '/skills/agent-orchestration/scripts')
import orch
p=orch._load_repo_policy(sys.argv[2], check_fs=False)
print(json.dumps(p['parsed']))`;

function compare(lines: string): void {
  const dir = mkdtempSync(join(tmpdir(), "tip-policy-"));
  try {
    writeFileSync(join(dir, "AGENTS.md"), `## Orchestration\n${lines}\n`);
    const py = spawnSync("python3", ["-c", script, root, dir], { encoding: "utf8", env: { ...process.env, AO_ENGINE: "python" } });
    assert.equal(py.status, 0, py.stderr);
    const facts = nodePreflightFacts({ env: process.env, cwd: dir }, { repoDir: dir, assets: new Map(), emit: () => {}, ledgerPath: join(dir, "ledger") });
    assert.deepEqual(facts.identityPolicy(null), JSON.parse(py.stdout));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

void test("tip policy retains Python values for retro and priority fields", () => {
  compare('- Retro lanes: {"default":"reviewed-pr",".github/workflows/**":"owner-decision"}\n- Retro land: `orch.py land-check --ref ITEM --risk LEVEL`\n- Retro: {"max_groups_per_day":8}\n- Priority: {"default_reach":"skill"}');
  compare('- Retro lanes: {}\n- Retro land: echo ok\n- Retro: {}\n- Priority: {"enabled":false,"default_reach":"repo"}');
});

void test("invalid and uncertain fields defer rather than accepting invalid policy", () => {
  for (const line of [
    '- Retro lanes: nope', '- Retro lanes: {"[":"direct"}', '- Retro lanes: {"default":"wrong"}',
    '- Retro land: `unterminated', '- Retro: {"max_groups_per_day":0}', '- Retro: []',
    '- Priority: {"enabled":"yes"}', '- Priority: []',
  ]) {
    assert.throws(() => compare(line));
  }
});
