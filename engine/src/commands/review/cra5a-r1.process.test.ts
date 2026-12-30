import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { makeRepo, makeBox, NOW, runPython, pinUuid } from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const forge = "github.com/acme/widget#1";
const local = ["--ref", "topic", "--self", "--run-id", "r1"];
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
void test("missing ledger parent is created only on write", () => {
  const { cwd } = makeRepo();
  const { box, assets, env } = makeBox();
  const dir = join(box, "new");
  const result = runReviewRoundCommand(
    [...local, "--assets", assets, "--ledger", join(dir, "ledger.jsonl")],
    { cwd, env },
  );
  assert.equal(result.status, "handled");
  assert.equal(existsSync(join(dir, "ledger.jsonl")), true);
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
void test("an ordinary review in another project can trigger the Python shadow advisory", () => {
  const { cwd } = makeRepo();
  const { run, compare, tsLedger, env, assets } = setup(cwd, "", other);
  const args = ["--ref", "PR-1", "--cap", "--repo-dir", cwd];
  const py = runPython(cwd, [...args, "--now", NOW, "--assets", assets, "--ledger", tsLedger], env);
  assert.ok(py.stdout.includes("current=distinct shadow=unresolved"));
  assert.deepEqual(run(args), { status: "defer", reason: "mixed review ref spellings" });
  assert.equal(compare(["--ref", forge, "--cap", "--repo-dir", cwd]), 3);
  assert.equal(readFileSync(tsLedger, "utf8"), other);
});
for (const kind of ["padding", "overlay", "policy"]) {
  void test("checkout admission: " + kind, (t) => {
    pinUuid(t);
    const { cwd } = makeRepo();
    if (kind === "policy")
      writeFileSync(
        join(cwd, "AGENTS.md"),
        '## Orchestration\n- Repo-name: widget\n- Review-options: {"post_cap_fix_review":"always"}\n',
      );
    const { run, compare, gitCalls, tsLedger } = setup(
      cwd,
      kind === "overlay" ? "harnesses: {}\n" : "",
    );
    const args = [
      ...local.map((v) => (kind === "padding" && v === "topic" ? " topic " : v)),
      "--repo-dir",
      cwd,
    ];
    if (kind !== "overlay") {
      compare(args);
      return;
    }
    const result = run(args);
    assert.equal(result.status, "defer");
    assert.deepEqual(gitCalls(), []);
    assert.equal(readFileSync(tsLedger, "utf8"), "");
  });
}

function checkDefer(
  ledger: string,
  args: string[],
  rc: number,
  output: string,
  reason?: string,
  allowGit = false,
) {
  const { cwd } = makeRepo();
  const { run, env, tsLedger, assets, gitCalls } = setup(cwd, "", ledger);
  const argv = [...args, "--repo-dir", cwd];
  const py = runPython(cwd, [...argv, "--now", NOW, "--assets", assets, "--ledger", tsLedger], env);
  assert.equal(py.rc, rc, py.stdout);
  assert.ok(py.stdout.includes(output), py.stdout);
  if (rc === 3) assert.equal(readFileSync(tsLedger, "utf8"), ledger);
  else assert.ok(readFileSync(tsLedger, "utf8").includes("ref_shadow"));
  writeFileSync(tsLedger, ledger);
  const before = gitCalls();
  const result = run(argv);
  assert.equal(result.status, "defer");
  if (reason !== undefined) assert.equal(result.reason, reason);
  assert.equal(readFileSync(tsLedger, "utf8"), ledger);
  if (!allowGit) assert.deepEqual(gitCalls(), before);
}
for (const [prior, requested] of [
  ["PR-042", "github.com/acme/widget#42"],
  ["pr-042", "PR-42"],
  ["acme/widget#042", "PR-42"],
] as const) {
  void test("zero-padded cap history " + prior + " vs " + requested, () => {
    const ledger = [1, 2, 3]
      .map(
        (n) =>
          JSON.stringify({
            event: "review-round",
            repo: "widget",
            ref: prior,
            run_id: "previous" + n,
            result: "clean",
            ref_identity: { version: 1, kind: "local", namespace: "widget", local_id: prior },
          }) + "\n",
      )
      .join("");
    checkDefer(
      ledger,
      ["--ref", requested, "--cap", "--close-and-redesign"],
      3,
      "hold review",
      "mixed review ref spellings",
    );
  });
}
void test("local self-review needs shadow resolution for another project", () => {
  checkDefer(
    other.replace("review-round", "self-review"),
    ["--ref", "PR-1", "--self", "--run-id", "s1"],
    0,
    "shadow=unresolved",
  );
});
void test("local self-review must not append under another project's forge identity", () => {
  checkDefer(
    other.replace("review-round", "self-review").replaceAll("acme/other", "acme/widget"),
    ["--ref", "#1", "--self", "--run-id", "s1"],
    3,
    "name the canonical project",
    "cross-project ref requires Python admission",
    true,
  );
});
void test("unrelated checkout policy does not apply to a named project", () => {
  const { cwd } = makeRepo();
  writeFileSync(
    join(cwd, "AGENTS.md"),
    '## Orchestration\n- Repo-name: widget\n- Review-options: {"post_cap_fix_review":"once"}\n',
  );
  const { compare } = setup(cwd);
  assert.equal(compare(["--ref", "topic", "--repo-name", "other", "--cap"]), 3);
});
void test("review round tagged as a skill component is excluded natively like Python", () => {
  const { cwd } = makeRepo();
  const row = {
    event: "review-round",
    repo: "widget",
    ref: "topic",
    run_id: "previous",
    result: "clean",
    component: "skill:agent-orchestration",
  };
  const { compare } = setup(cwd, "", JSON.stringify(row) + "\n");
  assert.equal(compare(["--ref", "topic", "--cap", "--repo-dir", cwd]), 3);
});

void test("non-Git target and absent ledger folders match Python on read and write", (t) => {
  pinUuid(t);
  for (const mode of [["--brief"], ["--cap"], ["--run-id", "r1"], ["--self", "--run-id", "r1"]]) {
    const { box, assets, env, pyLedger } = makeBox();
    const path = join(box, "missing", "nested", "ledger.jsonl");
    const args = [
      "--ref",
      "topic",
      "--assets",
      assets,
      "--repo-dir",
      box,
      "--now",
      NOW,
      ...mode,
      "--ledger",
    ];
    const py = runPython(box, [...args, pyLedger], env);
    const result = runReviewRoundCommand([...args, path], {
      cwd: box,
      env: { ...env, AO_ALLOW_PYTHON: "0" },
    });
    assert.equal(result.status, "handled", JSON.stringify({ result, py }));
    assert.equal(result.exitCode, py.rc);
    assert.equal(result.stdout, py.stdout.replaceAll(pyLedger, path));
    if (mode.includes("--brief")) assert.equal(existsSync(join(box, "missing")), false);
    assert.equal(
      existsSync(path) ? readFileSync(path, "utf8") : "",
      readFileSync(pyLedger, "utf8").replaceAll(pyLedger, path),
    );
  }
});
