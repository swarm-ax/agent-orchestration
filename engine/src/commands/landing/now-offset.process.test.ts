// `--now <...+13:00>` keeps its offset in land-check, under a process timezone that differs.
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { appendMergeChainChecked } from "./entry-p8b.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { appendRow, cleanRow, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";
import { nodePolicyFacts } from "./node-facts.ts";
import { nowOf } from "./node-review-context.ts";

process.env["TZ"] = "UTC";
const NOW = "2026-12-26T12:30:00+13:00";
const POLICY = "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n";

void test("a naive resets_at is read in the --now offset", (t) => {
  const fx = makeRepoFixture(POLICY);
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const env = { ...fx.env, TZ: "UTC" };
  const catalog = join(fx.dir, "catalog.yaml");
  writeFileSync(catalog, "models:\n  - id: model-x\n    family: beta\n    scores: {high: 90}\n");
  writeFileSync(
    fx.assets,
    JSON.stringify({
      preferences: { review: { cross_family_high_risk: false } },
      // Passed at 12:30+13:00, still ahead when read as UTC.
      providers: [
        { id: "pool-a", family: "beta", status: "exhausted", resets_at: "2026-12-26T12:00:00" },
      ],
      followups: [
        {
          kind: "preferred-review",
          ref: "item-1",
          needs: "!alpha/T2",
          thread: "review-thread",
          recorded_at: "2026-11-01T01:00:00Z",
        },
      ],
    }),
  );
  const flags = ["--ref", "item-1", "--risk", "high", "--repo-dir", fx.repo, "--now", NOW];
  flags.push("--base", fx.base, "--head", fx.head, "--assets", fx.assets, "--catalog", catalog);
  flags.push("--available", "pool-a:model-x", "--ledger");
  const [py, ts] = [join(fx.dir, "state/py.jsonl"), join(fx.dir, "state/ts.jsonl")];
  for (const file of [py, ts]) appendRow(file, cleanRow("item-1", fx.base, fx.head, "rev-1"));
  const expected = runPy([...flags, py], fx.repo, env);
  assert.equal(expected.exitCode, 3, JSON.stringify(expected));
  assert.deepEqual(landCheckCmd([...flags, ts], { cwd: fx.repo, env }), {
    status: "handled",
    ...expected,
    stdout: expected.stdout.replaceAll(py, ts),
  });
});

// The node path defers merge ranges today, so this composes the policy clock with the append itself.
void test("the merge-chain row is stamped in the --now offset", () => {
  const facts = nodePolicyFacts(
    { cwd: process.cwd(), env: {}, out: () => undefined },
    {
      a: { now: NOW },
      repoDir: process.cwd(),
      ledgerPath: "ledger.jsonl",
      assets: new Map(),
      rawAssets: new Map(),
      targetPolicy: {},
    },
  );
  const stamps: unknown[] = [];
  appendMergeChainChecked(
    {
      a: {},
      ledgerPath: "/tmp/ledger.jsonl",
      repo: "demo",
      ref: "item-1",
      now: nowOf(facts.now()),
      attempt: null,
      chain: { merges: ["a".repeat(40)] },
      head: "b".repeat(40),
      defer: () => undefined,
    },
    {
      realpath: (path) => path,
      makedirs: () => undefined,
      lock: (_path, work) => work(),
      recheck: (_path, _deadline, onStable) => (onStable(), null),
      appendLedger: (_path, entry) => void stamps.push(entry["ts"]),
      ledgerRevision: () => null,
    },
  );
  assert.deepEqual(stamps, [NOW]);
});
