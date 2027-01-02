import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import {
  cleanRow,
  git,
  github,
  makeAdapter,
  makeRepoFixture,
  runPy,
} from "./node-compositor-fixture.test.ts";

const target = "github.com/org/demo#7";
const policy = "## Orchestration\n- Repo-name: example\n- Land: squash merge\n";
type Row = Record<string, unknown>;

function fixture(t: TestContext, text = policy) {
  const fx = makeRepoFixture(text);
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const bin = join(fx.dir, "bin");
  mkdirSync(bin);
  const calls = join(fx.dir, "calls");
  const env = github({ ...fx, calls, bin }, false, true);
  const state = join(fx.dir, "state");
  const files = {
    ledger: join(state, "ledger.jsonl"),
    gates: join(state, "gates.json"),
    receipt: join(fx.dir, "receipt"),
  };
  const common = ["--repo", fx.repo, "--risk", "low", "--ledger", files.ledger];
  const write = (rows: readonly Row[]) => {
    const data = rows.map((row) => JSON.stringify(row) + "\n").join("");
    rmSync(files.gates, { force: true });
    rmSync(files.receipt, { force: true });
    writeFileSync(files.ledger, data);
    return data;
  };
  /** The native answer, equal to Python's, and whether it wrote anything. */
  const run = (args: readonly string[], rows: readonly Row[]) => {
    const all = [...common, "--assets", fx.assets, ...args];
    write(rows);
    const python = runPy(all, fx.repo, env);
    const data = write(rows);
    const got = landCheckCmd(all, { cwd: fx.repo, env });
    assert.deepEqual(got, { status: "handled", ...python });
    const wrote =
      readFileSync(files.ledger, "utf8") !== data ||
      existsSync(files.gates) ||
      existsSync(files.receipt);
    return { ...python, wrote };
  };
  const row = (ref: string, more: Row = {}): Row => ({
    ...cleanRow(ref, fx.base, fx.head, ref),
    repo: "example",
    result: "findings",
    ...more,
  });
  return { ...fx, ...files, run, row };
}

const outcomes = {
  alias: "ask the owner to decide whether to map candidate to example",
  retry: '--repo-name "$CANONICAL_PROJECT"',
  cap: "review-round --cap",
  plan: "overlaps",
};
const plan = (repo: string, reviewed = true) => [
  { ref: "w", repo, event: "implementation", role: "implementer", model: "m", result: undefined },
  ...(reviewed ? [{ ref: "w", repo, result: "clean", run_id: "r" }] : []),
];
const spent = ["a", "b", "c"].map((run_id) => ({ ref: target, run_id }));
const absent = { base: "1".repeat(40), head: "2".repeat(40) };

// `--repo-name candidate` names a project other than the one that owns the reviews.
const cases: [title: string, ref: string, rows: Row[], expected: keyof typeof outcomes][] = [
  ["shorthand against a canonical review", "#7", [{ ref: target }], "retry"],
  ["PR shorthand against a hash review", "PR-7", [{ ref: "#7" }], "retry"],
  ["canonical ref against a PR shorthand review", target, [{ ref: "PR-7" }], "retry"],
  ["spent rounds under another spelling", "#7", spent, "cap"],
  ["reviewed local plan of the owner", "#7", plan("example"), "plan"],
  ["reviewed local plan of the requested name", "#7", plan("candidate"), "plan"],
  ["no history", "#7", [], "alias"],
  ["another number", "#7", [{ ref: "github.com/org/demo#8" }], "alias"],
  ["a review of commits that this checkout lacks", "#7", [{ ref: target, ...absent }], "retry"],
  ["another repository, same number", "#7", [{ ref: "github.com/foo/bar#7" }], "retry"],
  ["a local label", "work", [{ ref: target }], "alias"],
  ["an unreviewed local plan", "#7", plan("example", false), "alias"],
];
for (const mode of ["without a forge", "--plan"]) {
  for (const [title, ref, rows, expected] of cases) {
    void test(`manual land-check ${mode}: ${title}`, (t) => {
      const fx = fixture(t);
      const args = ["--ref", ref, "--repo-name", "candidate"];
      if (mode === "--plan") args.push("--plan");
      const given = rows.map(({ ref: own, ...more }) => fx.row(String(own), more));
      const got = fx.run(args, given);
      assert.ok(got.stdout.includes(outcomes[expected]), got.stdout);
      if (expected === "alias") return;
      assert.ok(!got.stdout.includes(outcomes.alias), got.stdout);
      assert.equal(got.wrote, false);
    });
  }
}

const proof = { fetch: "forge.example/team/example" };
const proven = { authority: "forge.example", repo_path: "team/example", item_id: "7", proof };
const savedState: [title: string, row: Row, expected: string][] = [
  ["no review proves the project", { repo: undefined }, '--ref "$CHANGE_REQUEST_URL"'],
  ["the requested name owns the review", { repo: "candidate" }, outcomes.alias],
  ["another name owns the review", {}, outcomes.retry],
];
for (const [title, more, expected] of savedState) {
  void test(`land-check with a saved forge state: ${title}`, (t) => {
    const fx = fixture(t);
    const item = "forge.example/team/example#7";
    git(fx.repo, ["remote", "set-url", "origin", "git@forge.example:team/example.git"]);
    const saved = join(fx.dir, "forge.json");
    const range = { base: fx.base, base_ref: "main", head: fx.head };
    writeFileSync(saved, JSON.stringify({ repo: proof.fetch, target: item, ...range }));
    const ref_identity = { version: 1, kind: "unknown", ...proven };
    const args = ["--ref", item, "--repo-name", "candidate", "--forge-state", saved];
    args.push("--target", item, "--write-receipt", fx.receipt);
    const got = fx.run(args, [fx.row(item, { ref_identity, ...more })]);
    assert.ok(got.stdout.includes(expected), got.stdout);
    if (expected !== outcomes.alias) assert.equal(got.wrote, false);
  });
}

// tests/test_landing_adapter_policy.py has the Python original under the same name.
void test("candidate cannot disable the live base signal or choose the ledger repo", (t) => {
  const signal = fixture(t, policy + "- Review-signal: status:independent\n");
  const [repo, item] = ["forge.example/team/example", "forge.example/team/example#7"];
  git(signal.repo, ["remote", "set-url", "origin", "git@forge.example:team/example.git"]);
  const range = { base: signal.base, base_ref: "main", head: signal.head };
  const state = JSON.stringify({ repo, target: item, ...range });
  const adapter = makeAdapter(join(signal.dir, "read.py"), `print(${JSON.stringify(state)})`);
  const disabled = "## Orchestration\n- Repo-name: candidate\n- Review-signal: none\n";
  writeFileSync(join(signal.repo, "AGENTS.md"), disabled);
  const live = ["--ref", item, "--adapter", adapter, "--target", item];
  const why = signal.run(
    [...live, "--write-receipt", signal.receipt, "--repo-name", "example"],
    [signal.row(item, { result: "clean" })],
  );
  assert.equal(why.exitCode, 3);
  assert.ok(why.stdout.includes("configured signal"), why.stdout);
  assert.equal(existsSync(signal.receipt), false);

  const fx = fixture(t);
  const rows = [fx.row(target, { result: "clean" })];
  const args = ["--ref", target, "--adapter", "github", "--target", target];
  args.push("--write-receipt", fx.receipt);
  const held = fx.run([...args, "--repo-name", "candidate"], rows);
  assert.equal(held.exitCode, 3);
  assert.ok(held.stdout.includes(outcomes.retry), held.stdout);
  assert.equal(held.wrote, false);
  const ready = fx.run(args, rows);
  assert.equal(ready.exitCode, 0, ready.stdout);
  const saved = readFileSync(fx.receipt, "utf8").replaceAll(": ", ":");
  assert.ok(saved.includes('"ledger_repo":"example"'), saved);
});
