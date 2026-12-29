// Differential tests (TC-6..TC-9) for `validateLegacyOwners` against Python
// `orch_gate_identity_edges.validate_legacy_item_refs_map`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { parseYaml } from "../../core/yaml.ts";
import { Defer } from "../review/report-text.ts";
import { ASSOCIATION_POLICY_HOLD, validatedOwners, validateLegacyOwners } from "./legacy-owners.ts";

const EDGE_ORACLE = String.raw`import json, sys
sys.path.insert(0, sys.argv[1] + "/skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
edges = orch._sibling_module("orch_gate_identity_edges")
cases = json.loads(sys.argv[2])
out = []
for raw in cases:
    r = edges.validate_legacy_item_refs_map(raw, present=True)
    out.append({
        "valid": r.valid,
        "legacyValid": core._legacy_item_refs(raw) is not None,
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

void test("TC-6..TC-9 & F1/F2: validateLegacyOwners and validatedOwners vs both Python oracles", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "ao-legacy-edges-"));
  const repoRoot = resolve(import.meta.dirname, "../../../..");
  try {
    const cases: { name: string; raw: unknown; yaml: string; live: "accept" | "defer" }[] = [
      // TC-6: non-map, missing repo, current-task
      {
        name: "non-map",
        raw: "not-a-map",
        yaml: "preferences:\n  review:\n    legacy_item_refs: not-a-map\n",
        live: "defer",
      },
      {
        name: "missing-repo",
        raw: { "github.com/org/demo#7": { ref: "org/demo#7" } },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "github.com/org/demo#7": {ref: org/demo#7}\n',
        live: "defer",
      },
      {
        name: "current-task",
        raw: { "github.com/org/demo#7": { repo: "demo", ref: "current-task" } },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "github.com/org/demo#7": {repo: demo, ref: current-task}\n',
        live: "defer",
      },
      // F1: single-letter host with port keeps `a:4242-...` prefix (rejects `Repo.v2#7`)
      {
        name: "f1-flat-accept",
        raw: { "a:4242/Org/Repo.v2#7": { repo: "demo", ref: "a:4242-Org-Repo.v2#7" } },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "a:4242/Org/Repo.v2#7": {repo: demo, ref: "a:4242-Org-Repo.v2#7"}\n',
        live: "defer",
      },
      {
        name: "f1-flat-reject",
        raw: { "a:4242/Org/Repo.v2#7": { repo: "demo", ref: "Repo.v2#7" } },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "a:4242/Org/Repo.v2#7": {repo: demo, ref: "Repo.v2#7"}\n',
        live: "defer",
      },
      // F2 + TC-7: cases where both Python oracles agree are accepted by live `validatedOwners`
      {
        name: "port-443",
        raw: { "github.com:443/org/demo#7": { repo: "demo", ref: "org/demo#7" } },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "github.com:443/org/demo#7": {repo: demo, ref: org/demo#7}\n',
        live: "accept",
      },
      {
        name: "forge-8443",
        raw: { "forge.example:8443/Org/Repo#7": { repo: "demo", ref: "Org/Repo#7" } },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "forge.example:8443/Org/Repo#7": {repo: demo, ref: Org/Repo#7}\n',
        live: "accept",
      },
      {
        name: "forge-8443-git-url",
        raw: {
          "forge.example:8443/Org/Repo#7": {
            repo: "demo",
            ref: "https://forge.example:8443/Org/Repo.git/pull/7",
          },
        },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "forge.example:8443/Org/Repo#7": {repo: demo, ref: "https://forge.example:8443/Org/Repo.git/pull/7"}\n',
        live: "accept",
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
        live: "accept",
      },
      // F2: URLs with `@` in query or fragment fail full-ref validation; clean URL control passes.
      {
        name: "url-at-query",
        raw: {
          "github.com/org/demo#7": {
            repo: "demo",
            ref: "https://github.com/org/demo/pull/7?user=a@b",
          },
        },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "github.com/org/demo#7": {repo: demo, ref: "https://github.com/org/demo/pull/7?user=a@b"}\n',
        live: "defer",
      },
      {
        name: "url-at-fragment",
        raw: {
          "github.com/org/demo#7": {
            repo: "demo",
            ref: "https://github.com/org/demo/pull/7#a@b",
          },
        },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "github.com/org/demo#7": {repo: demo, ref: "https://github.com/org/demo/pull/7#a@b"}\n',
        live: "defer",
      },
      {
        name: "url-clean-control",
        raw: {
          "github.com/org/demo#7": {
            repo: "demo",
            ref: "https://github.com/org/demo/pull/7?tab=files#top",
          },
        },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "github.com/org/demo#7": {repo: demo, ref: "https://github.com/org/demo/pull/7?tab=files#top"}\n',
        live: "accept",
      },
      // F8: flattened route refs keep route in capture group 1 and item number in group 2.
      {
        name: "f8-flat-pull",
        raw: {
          "github.com/org/demo#7": { repo: "demo", ref: "https:-github.com-org-demo-pull-7" },
        },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "github.com/org/demo#7": {repo: demo, ref: "https:-github.com-org-demo-pull-7"}\n',
        live: "defer",
      },
      {
        name: "f8-flat-pull-files",
        raw: {
          "github.com/org/demo#7": { repo: "demo", ref: "https:-github.com-org-demo-pull-7-files" },
        },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "github.com/org/demo#7": {repo: demo, ref: "https:-github.com-org-demo-pull-7-files"}\n',
        live: "defer",
      },
      {
        name: "f8-flat-mr",
        raw: {
          "forge.example/Org/Repo#7": {
            repo: "demo",
            ref: "https:-forge.example-Org-Repo-merge_requests-7",
          },
        },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "forge.example/Org/Repo#7": {repo: demo, ref: "https:-forge.example-Org-Repo-merge_requests-7"}\n',
        live: "defer",
      },
      {
        name: "f8-flat-pull-mismatch",
        raw: {
          "github.com/org/demo#7": { repo: "demo", ref: "https:-github.com-org-demo-pull-8" },
        },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "github.com/org/demo#7": {repo: demo, ref: "https:-github.com-org-demo-pull-8"}\n',
        live: "defer",
      },
      // Oracle disagreement cases keep deferring in live `validatedOwners`
      {
        name: "issues-gh",
        raw: {
          "github.com/org/demo#7": {
            repo: "demo",
            ref: "https://github.com/org/demo/issues/7",
          },
        },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "github.com/org/demo#7": {repo: demo, ref: "https://github.com/org/demo/issues/7"}\n',
        live: "defer",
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
        live: "defer",
      },
      {
        name: "git-qual-gh",
        raw: { "github.com/org/demo#7": { repo: "demo", ref: "github.com/org/demo.git#7" } },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "github.com/org/demo#7": {repo: demo, ref: "github.com/org/demo.git#7"}\n',
        live: "defer",
      },
      {
        name: "host-qual",
        raw: { "github.com/org/demo#7": { repo: "demo", ref: "github.com:443/org/demo#7" } },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "github.com/org/demo#7": {repo: demo, ref: "github.com:443/org/demo#7"}\n',
        live: "defer",
      },
      // TC-8: duplicate folded hostless with GitHub involved -> rejected
      {
        name: "dup-gh",
        raw: {
          "gitlab.com/Org/Demo#7": { repo: "demo", ref: "Org/Demo#7" },
          "github.com/org/demo#7": { repo: "demo", ref: "org/demo#7" },
        },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "gitlab.com/Org/Demo#7": {repo: demo, ref: Org/Demo#7}\n      "github.com/org/demo#7": {repo: demo, ref: org/demo#7}\n',
        live: "defer",
      },
      // TC-9 (negative control): duplicate folded hostless on distinct non-GitHub hosts -> valid
      {
        name: "dup-non-gh",
        raw: {
          "gitlab.com/org/demo#7": { repo: "demo", ref: "org/demo#7" },
          "codeberg.org/Org/Demo#7": { repo: "demo", ref: "Org/Demo#7" },
        },
        yaml: 'preferences:\n  review:\n    legacy_item_refs:\n      "gitlab.com/org/demo#7": {repo: demo, ref: org/demo#7}\n      "codeberg.org/Org/Demo#7": {repo: demo, ref: Org/Demo#7}\n',
        live: "accept",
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
      legacyValid: boolean;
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
      assert.equal(actual.holdAction, exp.valid ? null : ASSOCIATION_POLICY_HOLD, c.name);
      if (c.live === "accept") {
        assert.equal(exp.valid && exp.legacyValid, true, `${c.name} both Python oracles`);
        assert.equal(validatedOwners(assets).length, exp.edges.length, `${c.name} live accept`);
      } else {
        assert.throws(() => validatedOwners(assets), Defer, `${c.name} live defer`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
