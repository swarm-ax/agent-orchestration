import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { nodeCompositorPorts } from "./entry-p9b.ts";
import { appendRow, cleanRow, git, makeRepoFixture } from "./node-compositor-fixture.test.ts";
import { nodeCheckoutGit } from "./node-facts.ts";
import { planDiscovery } from "./plan-discovery.ts";

function planner(t: TestContext) {
  const checkout = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  const { dir, repo, env, assets, base, head } = checkout;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, "ledger.jsonl");
  writeFileSync(ledger, "");
  const args = { repo, assets, base, head, ledger, plan: true, risk: "low", ref: "item-7" };
  const lines: string[] = [];
  const o = { cwd: repo, env, out: (line: string) => void lines.push(line) };
  // Exercise the planner independently of the CLI's earlier dirty-row admission guard.
  const ports = { ...nodeCompositorPorts(o), precheck: () => undefined };
  const run = (overrides: Partial<typeof ports> = {}) => {
    lines.length = 0;
    const code = planDiscovery(args, { ...ports, ...overrides }, (root) =>
      nodeCheckoutGit(o, root),
    );
    return { code, text: lines.join("\n") };
  };
  return { args, ports, run };
}

void test("candidate advice checks the staged tree and preserves the original round order", (t) => {
  const {
    args: { repo, ledger, base, head, ref },
    run,
  } = planner(t);
  const stage = (value: string) => {
    writeFileSync(join(repo, "feat.txt"), value);
    git(repo, ["add", "feat.txt"]);
  };
  stage("candidate\n");
  const tree = git(repo, ["write-tree"]);
  const prior = cleanRow(ref, base, head, "prior");
  appendRow(ledger, prior);
  appendRow(ledger, {
    ...cleanRow(ref, base, tree, "candidate"),
    dirty: true,
    candidate_parent: head,
    candidate_sha256: "a".repeat(64),
    role: "reviewer",
  });
  appendRow(ledger, prior);
  const result = run();
  assert.equal(result.code, 0);
  assert.ok(
    result.text.includes('test "$(git write-tree)" = ' + tree + " && git commit"),
    result.text,
  );
  assert.equal(git(repo, ["rev-parse", "HEAD"]), head);
  stage("different\n");
  assert.ok(run().text.includes("clean checkout"));
});

void test("an inferred project with review history holds before review", (t) => {
  const { ports, run, args } = planner(t);
  appendRow(args.ledger, cleanRow(args.ref, args.base, args.head, "prior"));
  const policy = ports.planPolicy;
  assert.ok(policy);
  const result = run({
    planPolicy: (pol) => ({ ...policy(pol), required: true, fixedRepo: false }),
  });
  assert.equal(result.code, 1);
  assert.ok(result.text.includes('--repo-name "$CANONICAL_PROJECT"'));
});

void test("scope advice schedules a fresh plan before verification", (t) => {
  const { run } = planner(t);
  const result = run({
    reviewEvidence: ([, pre]) => {
      pre.gate.planAdvice?.("record scope", ["orch.py scope --ref item-7"]);
      return 3;
    },
  });
  assert.equal(result.code, 0);
  assert.ok(result.text.includes("2. orch.py land-check --plan"), result.text);
});

const candidateOracle = String.raw`
import argparse,json,sys
sys.path.insert(0,"skills/agent-orchestration/scripts")
import orch
core=orch._review_outcome.args[0]
a=argparse.Namespace(**json.load(sys.stdin))
try:
    rows=core._review_rows(a.ledger,"demo",a.ref,aliases={},names={"alternate"},legacy=True,defer_range_diff_validation=True)
    action=core._sibling_module("orch_review_candidate").pending_action(core,a,a.repo,rows,a.base,a.head)
    print("commit" if action else "clean checkout")
except ValueError as error:
    print(str(error))
`;

void test("dirty plan agrees with Python on trusted names, range diffs and adjudication history", (t) => {
  const { args, ports, run } = planner(t);
  const { repo, ledger, base, head, ref } = args;
  writeFileSync(join(repo, "feat.txt"), "staged\n");
  git(repo, ["add", "feat.txt"]);
  const tree = git(repo, ["write-tree"]);
  const policy = ports.planPolicy;
  assert.ok(policy);
  const candidate = {
    ...cleanRow(ref, base, tree, "candidate"),
    repo: "alternate",
    dirty: true,
    candidate_parent: head,
    candidate_sha256: "a".repeat(64),
    role: "reviewer",
  };
  for (const rows of [
    [{ ...candidate, repo: "demo" }],
    [candidate],
    [{ ...candidate, scope: "range-diff" }],
    [{ ...candidate, run_id: "prior", scope: "range-diff" }, candidate],
    [{ ...candidate, items: [], adjudication_ids: ["missing"] }],
  ]) {
    writeFileSync(ledger, "");
    for (const row of rows) appendRow(ledger, row);
    const oracle = spawnSync("python3", ["-c", candidateOracle], {
      cwd: join(import.meta.dirname, "../../../.."),
      input: JSON.stringify(args),
      encoding: "utf8",
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    });
    assert.equal(oracle.status, 0, oracle.stderr);
    const result = run({
      planPolicy: (pol) => ({ ...policy(pol), trustedNames: new Set(["alternate"]) }),
    });
    const expected = oracle.stdout.trim();
    assert.ok(
      expected.length > 0 && result.text.includes(expected),
      JSON.stringify({ expected, result }),
    );
    assert.equal(result.code, expected.startsWith("restore") ? 1 : 0);
  }
});
