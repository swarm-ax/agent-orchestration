// Differential tests (TC-6..TC-9) for `validateLegacyOwners` against Python
// `orch_gate_identity_edges.validate_legacy_item_refs_map`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { parseYaml } from "../../core/yaml.ts";
import { ASSOCIATION_POLICY_HOLD, validateLegacyOwners } from "./legacy-owners.ts";

const EDGE_ORACLE = String.raw`import json, sys
sys.path.insert(0, sys.argv[1] + "/skills/agent-orchestration/scripts")
import orch
edges = orch._sibling_module("orch_gate_identity_edges")
cases = json.loads(sys.argv[2])
out = []
for raw in cases:
    r = edges.validate_legacy_item_refs_map(raw, present=True)
    out.append({
        "valid": r.valid,
        "reasonCode": r.reason_code,
        "edges": [
            {
                "canonicalTarget": e.canonical_target,
                "policyKey": f"{e.policy_key[0]}#{e.policy_key[1]}",
                "repo": e.repo,
                "ref": e.ref,
                "scopeKind": e.scope_kind,
            }
            for e in r.edges
        ],
    })
print(json.dumps(out))`;

void test("TC-6..TC-9: validateLegacyOwners matches Python orch_gate_identity_edges.validate_legacy_item_refs_map", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "ao-legacy-edges-"));
  const repoRoot = resolve(import.meta.dirname, "../../../..");
  try {
    const cases: { name: string; raw: unknown; yaml: string }[] = [
      // TC-6: non-map, missing repo, current-task
      {
        name: "non-map",
        raw: "not-a-map",
        yaml: "preferences:\n  review:\n    legacy_item_refs: not-a-map\n",
      },
      {
        name: "missing-repo",
        raw: { "github.com/org/demo#7": { ref: "org/demo#7" } },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "github.com/org/demo#7": {ref: org/demo#7}\n',
      },
      {
        name: "current-task",
        raw: { "github.com/org/demo#7": { repo: "demo", ref: "current-task" } },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "github.com/org/demo#7": {repo: demo, ref: current-task}\n',
      },
      // TC-7: .git suffix in URL, port :443, issues URL on github.com vs non-github.com, host-qualified ref
      {
        name: "port-443",
        raw: { "github.com:443/org/demo#7": { repo: "demo", ref: "org/demo#7" } },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "github.com:443/org/demo#7": {repo: demo, ref: org/demo#7}\n',
      },
      {
        name: "git-url",
        raw: {
          "github.com/org/demo#7": {
            repo: "demo",
            ref: "https://github.com/org/demo.git/pull/7",
          },
        },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "github.com/org/demo#7": {repo: demo, ref: "https://github.com/org/demo.git/pull/7"}\n',
      },
      {
        name: "issues-gh",
        raw: {
          "github.com/org/demo#7": {
            repo: "demo",
            ref: "https://github.com/org/demo/issues/7",
          },
        },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "github.com/org/demo#7": {repo: demo, ref: "https://github.com/org/demo/issues/7"}\n',
      },
      {
        name: "issues-gl",
        raw: {
          "gitlab.com/org/demo#7": {
            repo: "demo",
            ref: "https://gitlab.com/org/demo/issues/7",
          },
        },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "gitlab.com/org/demo#7": {repo: demo, ref: "https://gitlab.com/org/demo/issues/7"}\n',
      },
      {
        name: "host-qual",
        raw: {
          "github.com/org/demo#7": { repo: "demo", ref: "github.com:443/org/demo#7" },
        },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "github.com/org/demo#7": {repo: demo, ref: "github.com:443/org/demo#7"}\n',
      },
      // TC-8: duplicate folded hostless with GitHub involved -> rejected
      {
        name: "dup-gh",
        raw: {
          "gitlab.com/Org/Demo#7": { repo: "demo", ref: "Org/Demo#7" },
          "github.com/org/demo#7": { repo: "demo", ref: "org/demo#7" },
        },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "gitlab.com/Org/Demo#7": {repo: demo, ref: Org/Demo#7}\n      "github.com/org/demo#7": {repo: demo, ref: org/demo#7}\n',
      },
      // TC-9 (negative control): duplicate folded hostless on distinct non-GitHub hosts -> valid
      {
        name: "dup-non-gh",
        raw: {
          "gitlab.com/org/demo#7": { repo: "demo", ref: "org/demo#7" },
          "codeberg.org/Org/Demo#7": { repo: "demo", ref: "Org/Demo#7" },
        },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "gitlab.com/org/demo#7": {repo: demo, ref: org/demo#7}\n      "codeberg.org/Org/Demo#7": {repo: demo, ref: Org/Demo#7}\n',
      },
    ];
    const py = spawnSync(
      "python3",
      ["-c", EDGE_ORACLE, repoRoot, JSON.stringify(cases.map((c) => c.raw))],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: join(dir, "home"),
          CODEX_HOME: join(dir, "codex"),
          CLAUDE_CONFIG_DIR: join(dir, "claude"),
          AO_ENGINE: "python",
        },
      },
    );
    assert.equal(py.status, 0, py.stderr);
    const expected = JSON.parse(py.stdout) as {
      valid: boolean;
      reasonCode: string | null;
      edges: unknown[];
    }[];
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      const exp = expected[i];
      assert.ok(c !== undefined && exp !== undefined);
      const assets = parseYaml(c.yaml);
      assert.ok(assets instanceof Map);
      const actual = validateLegacyOwners(assets);
      assert.equal(actual.valid, exp.valid, c.name);
      assert.equal(actual.reasonCode, exp.reasonCode, c.name);
      assert.deepEqual(actual.edges, exp.edges, c.name);
      if (!exp.valid) assert.equal(actual.holdAction, ASSOCIATION_POLICY_HOLD, c.name);
      else assert.equal(actual.holdAction, null, c.name);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
