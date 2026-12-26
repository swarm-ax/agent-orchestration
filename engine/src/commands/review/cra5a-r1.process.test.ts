import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { makeRepo, makeBox, NOW, runPython, pinUuid } from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const forge = "github.com/acme/widget#1";
const local = ["--ref", "item", "--self", "--run-id", "r1"];
function setup(cwd: string, assets = "", ledger = "") {
  const box = makeBox(assets, ledger);
  const flags = ["--now", NOW, "--assets", box.assets, "--ledger", box.tsLedger];
  const run = (args: string[]) => runReviewRoundCommand([...args, ...flags], { cwd, env: box.env });
  const compare = (args: string[]) => {
    const argv = [...args, ...flags];
    const expected = runPython(cwd, argv, box.env);
    const bytes = readFileSync(box.tsLedger);
    writeFileSync(box.tsLedger, ledger);
    const result = run(args);
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, expected.rc);
    assert.equal(result.stdout, expected.stdout);
    assert.deepEqual(readFileSync(box.tsLedger), bytes);
    return result.exitCode;
  };
  return { ...box, run, compare };
}
void test("explicit null transfers hold in Python and defer before Git", () => {
  const { cwd } = makeRepo();
  for (const value of ["null", "~", ""]) {
    const { run, env, assets, tsLedger, gitCalls } = setup(
      cwd,
      "preferences:\n  review:\n    repo_transfers: " + value + "\n",
    );
    const args = [...local, "--repo-dir", cwd];
    assert.equal(run(args).status, "defer");
    assert.deepEqual(gitCalls(), []);
    assert.equal(
      runPython(cwd, [...args, "--now", NOW, "--assets", assets, "--ledger", tsLedger], env).rc,
      3,
    );
    assert.equal(readFileSync(tsLedger, "utf8"), "");
  }
});
void test("missing ledger parent leaves neither directory nor lock", () => {
  const { cwd } = makeRepo();
  const { box, assets, env, gitCalls } = makeBox();
  const dir = join(box, "new");
  const result = runReviewRoundCommand(
    [...local, "--assets", assets, "--ledger", join(dir, "ledger.jsonl")],
    { cwd, env },
  );
  assert.equal(result.status, "defer");
  assert.equal(existsSync(dir), false);
  assert.deepEqual(gitCalls(), []);
});
for (const shape of ["nested", "non-git", "include"]) {
  void test("local checkout parity: " + shape, (t) => {
    pinUuid(t);
    const { cwd } = makeRepo();
    const nested = join(cwd, "sub");
    mkdirSync(nested);
    const { compare, env, box } = setup(shape === "nested" ? nested : cwd);
    if (shape === "include") {
      delete env.GIT_CONFIG_GLOBAL;
      writeFileSync(join(env.HOME ?? "", ".gitconfig"), "[include]\n path = extra\n");
    }
    const args =
      shape === "non-git"
        ? ["--repo-dir", box, "--repo-name", "widget"]
        : shape === "nested"
          ? []
          : ["--repo-dir", cwd];
    compare([...local, ...args]);
  });
}
const other =
  JSON.stringify({
    event: "review-round",
    repo: "other",
    ref: "github.com/acme/other#1",
    run_id: "previous",
    result: "clean",
    ref_identity: {
      version: 1,
      authority: "github.com",
      repo_path: "acme/other",
      kind: "pr",
      item_id: "1",
      proof: { fetch: "github.com/acme/other" },
    },
  }) + "\n";
void test("another project's self-review does not block local cap or forge review", (t) => {
  pinUuid(t);
  const { cwd } = makeRepo();
  const { compare } = setup(cwd, "", other.replace("review-round", "self-review"));
  assert.equal(compare(["--ref", "PR-1", "--cap", "--repo-dir", cwd]), 3);
  assert.equal(compare(["--ref", forge, "--self", "--run-id", "r1", "--repo-dir", cwd]), 0);
});
void test("an ordinary review in another project can trigger the Python shadow advisory", () => {
  const { cwd } = makeRepo();
  const { run, tsLedger, env, assets } = setup(cwd, "", other);
  const args = ["--ref", "PR-1", "--cap", "--repo-dir", cwd];
  const py = runPython(cwd, [...args, "--now", NOW, "--assets", assets, "--ledger", tsLedger], env);
  assert.ok(py.stdout.includes("current=distinct shadow=unresolved"));
  assert.deepEqual(run(args), { status: "defer", reason: "mixed review ref spellings" });
  assert.equal(readFileSync(tsLedger, "utf8"), other);
});
for (const kind of ["padding", "overlay", "policy"]) {
  void test("early defer before Git: " + kind, () => {
    const { cwd } = makeRepo();
    if (kind === "policy")
      writeFileSync(
        join(cwd, "AGENTS.md"),
        '## Orchestration\n- Repo-name: widget\n- Review-options: {"post_cap_fix_review":"once"}\n',
      );
    const { run, gitCalls, tsLedger } = setup(cwd, kind === "overlay" ? "harnesses: {}\n" : "");
    const result = run([
      ...local.map((v) => (kind === "padding" && v === "item" ? " item " : v)),
      "--repo-dir",
      cwd,
    ]);
    assert.equal(result.status, "defer");
    assert.deepEqual(gitCalls(), []);
    assert.equal(readFileSync(tsLedger, "utf8"), "");
  });
}
