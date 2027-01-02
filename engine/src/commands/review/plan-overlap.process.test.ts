// The local-plan overlap of review-round against Python: stdout, exit code and ledger bytes.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { makeBox, makeRepo, NOW, pinUuid, runPython } from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";
import { admitRound } from "./round-admission.ts";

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

const upper = (sha: string) => sha.toUpperCase();
const padded = (sha: string) => ` ${sha} `;
/** Reviewed plans whose rows state their base as `spell` writes it. */
const stored = (spell: (sha: string) => string, plans: string[]) =>
  plans.flatMap((name) => {
    const more = { base: spell(base), ...(name === "" ? {} : { ref: name }) };
    return [impl(one, more), review(one, more)];
  });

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
  // Python reads the last part of a path too, so these name a numbered request.
  "a path to a PR label": { rows: reviewed, hold: "plan", ref: "./PR-7" },
  "a path to a number": { rows: reviewed, hold: "plan", ref: "./7" },
  "a parent path to a number": { rows: reviewed, hold: "plan", ref: "../7" },
  "a path to a number, cap": { rows: reviewed, hold: "plan", ref: "./7", args: ["--cap"] },
  "a path to a local name": { rows: reviewed, hold: "none", ref: "./topic" },
  // One plan holds however its base is stored; several hold only through a row stored canonically.
  "a plan with an upper case base": { rows: stored(upper, [""]), hold: "plan" },
  "two plans, one with a canonical base": {
    rows: [...reviewed, ...stored(upper, ["plan-y"])],
    hold: "conflict",
  },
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
  // The gate index sits beside the ledger; a second run on it would not repeat the gate rows.
  rmSync(tsLedger + ".gates.json", { force: true });
  const ts = runReviewRoundCommand(args, { cwd, env });
  assert.equal(ts.status, "handled", JSON.stringify({ ts, py }));
  // #3391: unverified PR-7 without a plan-overlap hold stops before writing; plan holds stay identical.
  if (each.ref === "PR-7" && each.hold === "none" && py.rc === 0) {
    assert.equal(ts.exitCode, 3);
    assert.equal(ts.stderr, "");
    assert.ok(
      ts.stdout.includes("hold review-round; PR-7 names no verified repository"),
      ts.stdout,
    );
    assert.ok(ts.stdout.includes(forge), ts.stdout);
    assert.equal(readFileSync(tsLedger, "utf8"), seed);
    return py.stdout;
  }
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

// The recording path: every result against the histories that hold and the ones that do not.
const histories: Record<string, Pick<Case, "rows" | "hold">> = {
  "a reviewed plan": { rows: reviewed, hold: "plan" },
  "two plans": { rows: [...reviewed, ...stored(String, ["plan-y"])], hold: "conflict" },
  "a plan without a review": { rows: [impl(one)], hold: "none" },
  "a plan on another base": {
    rows: [impl(two, { base: one }), review(two, { base: one })],
    hold: "none",
  },
};
for (const [name, each] of Object.entries(histories))
  for (const ref of [forge, "PR-7", "./7", "topic"])
    for (const result of ["clean", "findings", "regression"])
      void test(`plan overlap: ${result} on ${ref} with ${name}`, (t) => {
        const args = ["--run-id", "n", "--result", result, "--evidence", "e"];
        args.push(...ranged(base, two).slice(1));
        answer(t, { ...each, ref, args, ...(ref === "topic" ? { hold: "none" } : {}) });
      });

// Python finds these plans but holds only through a row stored with the canonical base.
for (const [name, spell] of Object.entries({ upper, padded }))
  for (const args of [self, ["--cap"]])
    void test(`plan overlap: two plans with ${name} bases defer, ${args[0]}`, () => {
      const seed = stored(spell, ["plan-x", "plan-y"]).map((row) => JSON.stringify(row) + "\n");
      const { env, assets, tsLedger } = makeBox("", seed.join(""));
      const argv = ["--ref", forge, ...args, "--repo-dir", repo.cwd, "--assets", assets];
      argv.push("--ledger", tsLedger, "--now", NOW);
      assert.equal(runReviewRoundCommand(argv, { cwd: repo.cwd, env }).status, "defer");
      assert.equal(readFileSync(tsLedger, "utf8"), seed.join(""));
      const py = runPython(repo.cwd, argv, env);
      assert.ok(!py.stdout.includes("name the canonical project"), py.stdout);
    });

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

// Python reads the policy of the given directory, or of the repository root when it has none.
const conflicting = [...reviewed, ...stored(String, ["plan-y"])];
const modes = {
  self,
  cap: ["--cap"],
  brief: ["--brief"],
};
for (const [mode, args] of Object.entries(modes))
  for (const spelled of ["omitted", "relative", "absolute"] as const)
    for (const local of [undefined, "gadget"])
      void test(`plan overlap: ${mode} in a subdirectory, ${spelled} --repo-dir, policy ${local ?? "at the root"}`, (t) => {
        const inner = join(repo.cwd, local ?? "plain");
        mkdirSync(inner, { recursive: true });
        if (local !== undefined)
          writeFileSync(join(inner, "AGENTS.md"), `## Orchestration\n- Repo-name: ${local}\n`);
        const dirs = {
          omitted: [],
          relative: ["--repo-dir", "."],
          absolute: ["--repo-dir", inner],
        };
        const out = answer(t, { rows: conflicting, hold: "conflict", args }, inner, dirs[spelled]);
        assert.ok(out.includes(`verified projects: ${local ?? "widget"}\n`), out);
      });

void test("another command leaves a path to a number near a plan to Python", () => {
  const seed = reviewed.map((row) => JSON.stringify(row) + "\n").join("");
  const { env, assets, tsLedger } = makeBox("", seed);
  const admission = (ref: string) =>
    admitRound({ cmd: "launch", ref, repo_dir: repo.cwd, assets, ledger: tsLedger }, repo.cwd, env);
  assert.throws(
    () => admission("./7").admissionHold("widget"),
    (error) => String(error).includes("unported review history"),
  );
  assert.equal(admission("topic").admissionHold("widget"), undefined);
});
