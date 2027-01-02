import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import {
  ALIAS_CANON,
  makeBox,
  makeRepo,
  NOW,
  pinUuid,
  runPython,
} from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const forge = "github.com/acme/widget#42";
const self = ["--self", "--run-id", "s1"];
const proof = {
  version: 1,
  kind: "pr",
  authority: "github.com",
  repo_path: "acme/widget",
  item_id: "42",
  proof: { fetch: "github.com/acme/widget" },
};
const local = (namespace: unknown) => ({
  version: 1,
  kind: "local",
  namespace,
  local_id: "feat-x",
});
const prior = {
  event: "self-review",
  run_id: "p1",
  repo: "widget",
  ref: forge,
  ref_identity: proof,
};
function setup(t: TestContext) {
  pinUuid(t);
  const { cwd, git, base, head } = makeRepo();
  const { env, assets, tsLedger, gitCalls } = makeBox(ALIAS_CANON);
  function compare(rows: object[], ref: string, mode: string[], defer: boolean, allowGit = false) {
    const seed = rows.map((row) => JSON.stringify(row) + "\n").join("");
    const args = [
      "--ref",
      ref,
      ...mode,
      "--repo-dir",
      cwd,
      "--assets",
      assets,
      "--ledger",
      tsLedger,
      "--now",
      NOW,
    ];
    writeFileSync(tsLedger, seed);
    const py = runPython(cwd, args, env);
    const expected = readFileSync(tsLedger, "utf8");
    writeFileSync(tsLedger, seed);
    const calls = gitCalls();
    const result = runReviewRoundCommand(args, { cwd, env });
    if (defer) {
      assert.equal(result.status, "defer", JSON.stringify({ py, result }));
      assert.equal(readFileSync(tsLedger, "utf8"), seed);
      if (!allowGit) assert.deepEqual(gitCalls(), calls);
    } else if (
      py.rc === 0 &&
      mode === self &&
      (ref === "PR-1" || ref === "0042") &&
      result.status === "handled"
    ) {
      // #3391: unverified short refs hold before writing rather than recording an unverified row.
      assert.equal(result.exitCode, 3);
      assert.equal(result.stderr, "");
      assert.ok(result.stdout.includes("names no verified repository"), result.stdout);
      assert.equal(readFileSync(tsLedger, "utf8"), seed);
    } else {
      assert.equal(result.status, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, py.rc);
      assert.equal(result.stdout, py.stdout);
      assert.equal(readFileSync(tsLedger, "utf8"), expected);
    }
    return { ...py, expected };
  }
  return { git, base, head, compare };
}

for (const value of [
  "widget",
  "canon",
  " widget ",
  "dir/widget",
  "widget/",
  "dir\\widget",
  "WIDGET",
  "",
  null,
  42,
]) {
  for (const field of ["forge", "local", "namespace"]) {
    void test("ledger alias " + field + " " + JSON.stringify(value), (t) => {
      const { compare } = setup(t);
      const ref = field === "forge" ? forge : "feat-x";
      const row = {
        ...prior,
        ref,
        repo: field === "namespace" ? "widget" : value,
        ref_identity: field === "forge" ? proof : local(value),
      };
      // Exact local identity in the foreign namespace proves a distinct case-sensitive alias.
      const defer =
        !(field === "local" && value === "WIDGET") &&
        value !== "widget" &&
        value !== "canon" &&
        (field !== "namespace" || typeof value !== "string" || value === "");
      const allowGit = defer && typeof value === "string" && value !== "";
      for (const mode of [self, ["--cap"]]) {
        const py = compare([row], ref, mode, defer, allowGit);
        if (value === " widget " && field === "forge") {
          assert.equal(py.rc, 3);
          assert.ok(py.stdout.includes("verified projects:"), py.stdout);
        }
        if (value === " widget " && field === "local" && mode === self) {
          assert.ok(py.stdout.includes("shadow=distinct"), py.stdout);
          assert.ok(py.expected.includes("ref_shadow"));
        }
      }
    });
  }
}

void test("a case variant cannot claim the checkout namespace", (t) => {
  const { compare } = setup(t);
  const row = { ...prior, ref: "feat-x", repo: "WIDGET", ref_identity: local("widget") };
  for (const mode of [self, ["--cap"]]) compare([row], "feat-x", mode, true, true);
});

for (const length of [63, 64, 65, 128]) {
  void test("legacy plan length " + length, (t) => {
    const { git, base, head, compare } = setup(t);
    git("update-ref", "refs/remotes/origin/main", base);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git("commit", "--allow-empty", "-m", "extend");
    const plan = { repo: "widget", ref: "x".repeat(length), base, head };
    const rows = [
      { ...plan, event: "implementation", run_id: "i1" },
      { ...plan, event: "review-round", run_id: "r0", result: "clean" },
    ];
    for (const ref of [forge, "PR-1"])
      for (const mode of [self, ["--cap"]]) {
        const py = compare(rows, ref, mode, false);
        if (length !== 64) {
          assert.equal(py.rc, 3);
          assert.ok(py.stdout.includes("local plan "), py.stdout);
        }
      }
  });
}

for (const label of [
  "a".repeat(61) + "#42",
  "a#b#42",
  "a/pull/7#42",
  "PR# 42",
  "https://github.com/acme/widget/pull/4\t2",
]) {
  void test("shadow candidate " + JSON.stringify(label), (t) => {
    const { compare } = setup(t);
    for (const row of [
      { event: "self-review", repo: "widget", run_id: "p1", ref: label },
      {
        ...prior,
        ref: "other",
        ref_identity: { ...local("widget"), external: "unverified", local_id: label },
      },
    ]) {
      const defer = label.length === 64 && "ref_identity" in row;
      const py = compare([row], forge, self, defer);
      assert.ok(py.stdout.includes("shadow=") || py.rc === 3, py.stdout);
    }
  });
}

for (const label of ["a#b#042 ", "a#b#0042", " PR-042 ", "a/pull/7#042", "feat?x", "feat@x"]) {
  void test("legacy cap key " + JSON.stringify(label), (t) => {
    const { compare } = setup(t);
    const row = {
      event: "review-round",
      repo: "widget",
      run_id: "p1",
      ref: label,
      result: "clean",
    };
    const py = compare([row], label.startsWith("feat") ? "feat-x" : forge, ["--cap"], false);
    assert.ok(py.stdout.includes("shadow=") || py.stdout.includes("(0/3)"), py.stdout);
  });
}

for (const name of [" widget ", " canon ", "widget", "canon"]) {
  void test("explicit CLI project " + JSON.stringify(name), (t) => {
    const { compare } = setup(t);
    compare([prior], forge, [...self, "--repo-name", name], false);
  });
}

for (const run of [undefined, "", 0, " ", "r".repeat(201), "0"]) {
  void test("cap position versus textual run " + String(JSON.stringify(run)).slice(0, 10), (t) => {
    const { compare } = setup(t);
    const review = { ...prior, event: "review-round", result: "clean" };
    const py = compare(
      [
        { ...review, run_id: run },
        { ...review, run_id: "0" },
      ],
      forge,
      ["--cap"],
      run === 0,
      true,
    );
    assert.ok(py.stdout.includes(run === "0" ? "(1/3)" : "(2/3)"), py.stdout);
  });
}

for (const repo of ["widget", "canon", " widget ", "dir/widget", "widget/"]) {
  void test("project join in plan " + JSON.stringify(repo), (t) => {
    const { git, base, head, compare } = setup(t);
    git("update-ref", "refs/remotes/origin/main", base);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git("commit", "--allow-empty", "-m", "extend");
    const plan = { ref: "topic", base, head };
    const rows = [
      { ...plan, repo, event: "implementation", run_id: "i1" },
      { ...plan, repo: "canon", event: "review-round", run_id: "r0", result: "clean" },
    ];
    const joins = repo === "widget" || repo === "canon";
    const py = compare(rows, forge, ["--cap"], false);
    assert.equal(py.stdout.includes("local plan "), joins, py.stdout);
  });
}

void test("shadow keeps the raw short number", (t) => {
  const { compare } = setup(t);
  const capRow = {
    event: "review-round",
    repo: "widget",
    run_id: "p1",
    ref: "a#b#0042",
    result: "clean",
  };
  const cap = compare([capRow], "0042", ["--cap"], false);
  assert.ok(
    cap.stdout.includes("advisory: 0042 (cap) current=distinct shadow=unresolved"),
    cap.stdout,
  );
  const row = { event: "self-review", repo: "widget", run_id: "p1", ref: "a#b#0042" };
  const py = compare([row], "0042", self, false);
  assert.ok(py.stdout.includes("shadow=") || py.rc === 3, py.stdout);
});

void test("an unrelated URL number with a shared prefix stays independent", (t) => {
  const { compare } = setup(t);
  const ref = "https://github.com/acme/widget/pull/421";
  compare([{ event: "self-review", repo: "widget", run_id: "p1", ref }], forge, self, false);
});
