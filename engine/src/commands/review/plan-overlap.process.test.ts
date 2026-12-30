// The local-plan overlap of review-round against Python: stdout, exit code and ledger bytes.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { makeBox, makeRepo, NOW, pinUuid, runPython } from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

type Row = Record<string, unknown>;
const forge = "github.com/acme/widget#7";
const self = ["--self", "--run-id", "s1"];
const NONE = "a".repeat(40);
const forgeId = (item: string, path = "acme/widget") => ({
  version: 1,
  kind: "pr",
  authority: "github.com",
  repo_path: path,
  item_id: item,
  proof: { fetch: `github.com/${path}` },
});

/** One checkout for the table: base - one - two - three on main, and `side` off the base. */
const repo = makeRepo();
const commit = (message: string) => {
  repo.git("commit", "--allow-empty", "-m", message);
  return repo.git("rev-parse", "HEAD");
};
const { base, head: one } = repo;
const two = commit("two");
const three = commit("three");
repo.git("checkout", "-q", "-b", "side", base);
const side = commit("side");
repo.git("checkout", "-q", "main");

const plan = (event: string, head: string, more: Row = {}): Row => ({
  event,
  repo: "widget",
  ref: "plan-x",
  run_id: event + head.slice(0, 6),
  base,
  head,
  ...(event === "review-round" ? { result: "clean" } : { role: "implementer" }),
  ...more,
});
const impl = (head: string, more: Row = {}) => plan("implementation", head, more);
const review = (head: string, more: Row = {}) => plan("review-round", head, more);
const own = (head: string, more: Row = {}) =>
  impl(head, { ref: forge, ref_identity: forgeId("7"), run_id: "own", ...more });
const ranged = (from: string, to: string) => ["--cap", "--base", from, "--head", to];

type Case = {
  rows: Row[];
  /** What Python's stdout names: the plan, a conflict between plans, or neither. */
  hold: "plan" | "conflict" | "none";
  ref?: string;
  args?: string[];
  assets?: string;
};
const reviewed = [impl(one), review(one)];
const cases: Record<string, Case> = {
  "a rangeless self pass": { rows: reviewed, hold: "plan" },
  "a rangeless cap": { rows: reviewed, hold: "plan", args: ["--cap"] },
  "a round with its range": {
    rows: reviewed,
    hold: "plan",
    args: ["--run-id", "n", "--result", "clean", "--evidence", "e", ...ranged(base, two).slice(1)],
  },
  "the exact reviewed range": { rows: reviewed, hold: "plan", args: ranged(base, one) },
  "an upper case range": {
    rows: reviewed,
    hold: "plan",
    args: ranged(base.toUpperCase(), one.toUpperCase()),
  },
  "a base only": { rows: reviewed, hold: "none", args: ["--cap", "--base", base] },
  "a head only": { rows: reviewed, hold: "none", args: ["--cap", "--head", two] },
  "a branch for a base": { rows: reviewed, hold: "none", args: ranged("main", two) },
  "a short base": { rows: reviewed, hold: "none", args: ranged(base.slice(0, 12), two) },
  "an empty range": { rows: reviewed, hold: "none", args: ranged(base, base) },
  "a child stacked on the plan": { rows: reviewed, hold: "none", args: ranged(one, two) },
  "a sibling of the plan": { rows: reviewed, hold: "none", args: ranged(base, side) },
  "a head that is not in the checkout": { rows: reviewed, hold: "none", args: ranged(base, NONE) },
  "a plan without a review": { rows: [impl(one)], hold: "none" },
  "a review before its implementation": { rows: [review(one), impl(one)], hold: "none" },
  "a chain that advances": { rows: [impl(one), review(one), review(two)], hold: "plan" },
  "a chain past the requested head": {
    rows: [impl(one), review(one), review(three)],
    hold: "none",
    args: ranged(base, two),
  },
  "a chain that forks": { rows: [impl(one), review(one), review(side)], hold: "none" },
  "a review on another base": { rows: [impl(one), review(two, { base: one })], hold: "none" },
  "a later scope that extends the plan": {
    rows: [impl(one), review(one), impl(two), review(two)],
    hold: "plan",
  },
  "a repeated scope": {
    rows: [impl(one), impl(one, { run_id: "again" }), review(one)],
    hold: "conflict",
  },
  "two plans on one range": {
    rows: [...reviewed, impl(one, { ref: "plan-y" }), review(one, { ref: "plan-y" })],
    hold: "conflict",
  },
  "two plans and aliases": {
    rows: [...reviewed, impl(one, { ref: "plan-y" }), review(one, { ref: "plan-y" })],
    hold: "conflict",
    args: ["--cap"],
    assets: "preferences:\n  ledger:\n    repo_aliases:\n      wdg: widget\n      zed: other\n",
  },
  "a plan of another project": {
    rows: [impl(one, { repo: "other" }), review(one, { repo: "other" })],
    hold: "plan",
  },
  "a plan joined by an alias": {
    rows: [impl(one, { repo: "wdg" }), review(one)],
    hold: "plan",
    assets: "preferences:\n  ledger:\n    repo_aliases:\n      wdg: widget\n",
  },
  "a plan with a slash in its identity": {
    rows: [impl(one), review(one)].map((row) => ({
      ...row,
      ref_identity: { version: 1, kind: "local", namespace: "widget", local_id: "plan/x" },
    })),
    hold: "plan",
  },
  "a plan recorded on a number": {
    rows: [impl(one, { ref: "PR-3" }), review(one, { ref: "PR-3" })],
    hold: "none",
  },
  "an item with its own earlier scope": { rows: [own(one), ...reviewed], hold: "none" },
  "an item with its own scope on another base": {
    rows: [...reviewed, own(two, { base: one })],
    hold: "none",
  },
  "an item whose later scope extends the plan": { rows: [...reviewed, own(two)], hold: "plan" },
  "an item whose later scope left the plan": { rows: [...reviewed, own(side)], hold: "none" },
  "another item's scope": {
    rows: [own(one, { ref: "github.com/acme/widget#8", ref_identity: forgeId("8") }), ...reviewed],
    hold: "plan",
  },
  "a web URL": { rows: reviewed, hold: "plan", ref: "https://github.com/acme/widget/pull/7" },
  "a numbered label": { rows: reviewed, hold: "plan", ref: "PR-7" },
  "a bare number": { rows: reviewed, hold: "plan", ref: "7" },
  "a ref of an unknown repository": { rows: reviewed, hold: "plan", ref: "github.com/x/y#7" },
  "a local ref": { rows: reviewed, hold: "none", ref: "topic" },
  "a local ref with a slash": { rows: reviewed, hold: "none", ref: "topic/one" },
  "a skill row": {
    rows: reviewed.map((row) => ({ ...row, component: "skill:agent-orchestration" })),
    hold: "none",
  },
};

function answer(t: TestContext, each: Case, cwd = repo.cwd, dir: string[] = ["--repo-dir", cwd]) {
  pinUuid(t);
  const seed = each.rows.map((row) => JSON.stringify(row) + "\n").join("");
  const { env, assets, tsLedger } = makeBox(each.assets ?? "", seed);
  const args = ["--ref", each.ref ?? forge, ...(each.args ?? self), ...dir];
  args.push("--assets", assets, "--ledger", tsLedger, "--now", NOW);
  const py = runPython(cwd, args, env);
  const expected = readFileSync(tsLedger, "utf8");
  writeFileSync(tsLedger, seed);
  const ts = runReviewRoundCommand(args, { cwd, env });
  assert.equal(ts.status, "handled", JSON.stringify({ ts, py }));
  assert.deepEqual([ts.exitCode, ts.stdout], [py.rc, py.stdout]);
  assert.equal(readFileSync(tsLedger, "utf8"), expected);
  const [named, conflict] = [" overlaps ", "name the canonical project"];
  assert.equal(py.stdout.includes(named), each.hold === "plan", py.stdout);
  assert.equal(py.stdout.includes(conflict), each.hold === "conflict", py.stdout);
  if (each.hold !== "none") {
    assert.equal(py.rc, 3);
    assert.equal(expected, seed);
  }
  return py.stdout;
}

for (const [name, each] of Object.entries(cases))
  void test("plan overlap: " + name, (t) => void answer(t, each));

for (const [name, args] of [
  ["one remote tip", ["--cap"]],
  ["a self pass", self],
] as const) {
  void test("plan overlap: two remotes that disagree on the tip, " + name, (t) => {
    const forked = makeRepo({ extraRemotes: [["fork", "https://github.com/me/widget.git"]] });
    const rows = [impl(forked.head), review(forked.head)].map((r) => ({ ...r, base: forked.base }));
    const each = { rows, args: [...args] };
    answer(t, { ...each, hold: "plan" }, forked.cwd);
    forked.git("update-ref", "refs/remotes/fork/main", forked.head);
    forked.git("symbolic-ref", "refs/remotes/fork/HEAD", "refs/remotes/fork/main");
    answer(t, { ...each, hold: "none" }, forked.cwd);
  });
}

void test("plan overlap: the hold repeats --repo-dir as typed", (t) => {
  const out = answer(t, { rows: reviewed, hold: "plan" }, repo.cwd, []);
  assert.ok(out.includes("--repo-dir . "), out);
  const inner = join(repo.cwd, "inner dir");
  mkdirSync(inner, { recursive: true });
  const repeated = [...reviewed, impl(one, { run_id: "again" }), review(one, { run_id: "r2" })];
  for (const each of [
    { rows: reviewed, hold: "plan" },
    { rows: repeated, hold: "conflict" },
  ] as const)
    answer(t, each, inner, ["--repo-dir", ".."]);
});
