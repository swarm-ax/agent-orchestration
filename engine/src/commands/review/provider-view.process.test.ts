import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { landCheckCmd } from "../landing/entry-p9b.ts";
import {
  appendRow,
  cleanRow,
  makeRepoFixture,
  runPy,
} from "../landing/node-compositor-fixture.test.ts";

function fixture(t: TestContext, policy: boolean | string, emergency: boolean) {
  const fx = makeRepoFixture(
    "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n- Review-options: " +
      JSON.stringify({ cross_family_high_risk: policy }) +
      "\n",
  );
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { dir, repo, base, head, assets, env } = fx;
  const catalog = join(dir, "catalog.yaml");
  writeFileSync(
    catalog,
    `models:
  - { id: alpha, family: a, provider: first, rating: 30, scores: { high: 30 } }
  - { id: beta, family: b, provider: second, rating: 90, scores: { high: 90 }${emergency ? ", cost: emergency" : ""} }
`,
  );
  const ledger = join(dir, "state", "ledger.jsonl");
  const model = { model: "alpha", family: "a", provider: "first", effort: "high" };
  const fetch = "github.com/org/demo";
  const ref = fetch + "#7";
  const adapter = join(dir, "adapter");
  const state = {
    repo: fetch,
    target: ref,
    base,
    head,
    base_ref: "main",
    draft: false,
    merge_queue: false,
  };
  writeFileSync(adapter, "#!/bin/sh\ncat >/dev/null\necho '" + JSON.stringify(state) + "'\n", {
    mode: 0o755,
  });
  appendRow(ledger, {
    event: "implementation",
    repo: "demo",
    ref: "github.com-org-demo#7",
    ref_identity: {
      version: 1,
      kind: "pr",
      authority: "github.com",
      repo_path: "org/demo",
      item_id: "7",
      proof: { fetch },
    },
    ref_shadow: { source: "history" },
    base,
    head,
    role: "implementer",
    ...model,
  });
  appendRow(ledger, {
    ...cleanRow(ref, base, head, "review"),
    ...model,
    author_family: "a",
    implementer: "alpha",
    role: "reviewer",
    relation: "same-family",
  });
  const args = [
    "--ref",
    ref,
    "--risk",
    "high",
    "--repo-dir",
    repo,
    "--target",
    ref,
    "--adapter",
    adapter,
    "--write-receipt",
    join(dir, "state", "receipt"),
    "--assets",
    assets,
    "--catalog",
    catalog,
    "--available",
    "first:alpha,route:beta",
    "--ledger",
    ledger,
  ];
  return { ...fx, ledger, args, run: () => landCheckCmd(args, { cwd: repo, env }) };
}

for (const [policy, emergency, grant, code] of [
  [true, false, false, 3],
  [true, true, true, 3],
  [true, true, false, 0],
  ["strict", true, false, 3],
] as const) {
  void test(`landing aliases: policy=${policy} emergency=${emergency} grant=${grant}`, (t) => {
    const fx = fixture(t, policy, emergency);
    writeFileSync(
      fx.assets,
      "providers:\n  - id: first\n  - id: second\n    aliases: [route, spare]\n" +
        (grant ? 'preferences:\n  approved_emergency: ["spare:*"]\n' : ""),
    );
    const before = readFileSync(fx.ledger);
    const expected = runPy(fx.args, fx.repo, fx.env);
    assert.equal(expected.exitCode, code, JSON.stringify(expected));
    assert.ok(expected.stdout.includes(code === 3 ? "cross-family" : "same-family"));
    rmSync(join(fx.dir, "state", "receipt"), { force: true });
    writeFileSync(fx.ledger, before);
    assert.deepEqual(fx.run(), { ...expected, status: "handled" });
  });
}

void test("invalid provider views refuse before landing output, ledger writes or locks", (t) => {
  const fixAliases = "fix provider aliases in assets.yaml so each name identifies one pool";
  for (const [config, expectedCode, reason, action] of [
    [
      "  - id: FIRST",
      1,
      "duplicate provider ID FIRST",
      "merge the provider entries in assets.yaml and keep the most restrictive quota state",
    ],
    ["  - id: second\n    aliases: [first]", 3, "an ambiguous provider alias", fixAliases],
    ["  - id: second\n    aliases: [bad alias]", 1, "an invalid provider alias", fixAliases],
    [
      "  - id: second\n    aliases: route",
      1,
      "an invalid provider alias list or pool ID",
      fixAliases,
    ],
  ] as const) {
    const fx = fixture(t, true, false);
    writeFileSync(fx.assets, "providers:\n  - id: first\n" + config + "\n");
    const snapshot = () =>
      readdirSync(join(fx.dir, "state")).map((name) => [
        name,
        readFileSync(join(fx.dir, "state", name)),
      ]);
    const before = snapshot();
    assert.deepEqual(fx.run(), {
      status: "handled",
      exitCode: 1,
      stdout: "",
      stderr: `error: reviewer selection: ${reason}\naction: ${action}\n`,
    });
    assert.deepEqual(snapshot(), before);
    const expected = runPy(fx.args, fx.repo, fx.env);
    assert.equal(expected.exitCode, expectedCode, JSON.stringify(expected));
  }
});
