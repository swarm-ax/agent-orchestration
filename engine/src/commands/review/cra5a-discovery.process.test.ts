import assert from "node:assert/strict";
import child from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { test, type TestContext } from "node:test";

import { makeBox, makeRepo, NOW, pinUuid, runPython } from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const forge = "github.com/acme/widget#1";
const url = "https://github.com/acme/widget/pull/1";
const mixed = "mixed review ref spellings";
const history = "unported review history";
const modes = [["--self", "--run-id", "next"], ["--cap"]];
const local = (local_id: string) => ({ version: 1, kind: "local", namespace: "widget", local_id });

function setup(t: TestContext) {
  pinUuid(t);
  const { cwd, base, head, git } = makeRepo();
  const { tsLedger, assets, env, gitCalls } = makeBox(
    "preferences:\n  review:\n    max_rounds: 1\n    on_cap: ask\n",
  );
  const flags = ["--repo-dir", cwd, "--assets", assets, "--ledger", tsLedger, "--now", NOW];
  const seed = (prior: string) => {
    for (const args of [
      ["--self", "--run-id", "first"],
      [
        "--result",
        "clean",
        "--run-id",
        "prior",
        "--base",
        base,
        "--head",
        head,
        "--evidence",
        "ev",
      ],
    ]) {
      const py = runPython(cwd, ["--ref", prior, ...args, ...flags], env);
      assert.equal(py.rc, 0, py.stdout);
    }
  };
  const rows = (...values: object[]) =>
    writeFileSync(tsLedger, values.map((row) => JSON.stringify(row) + "\n").join(""));
  function compare(ref: string, args: string[], reason?: string, holdShortRef = false) {
    const argv = ["--ref", ref, ...args, ...flags];
    const before = readFileSync(tsLedger);
    const py = runPython(cwd, argv, env);
    const expected = readFileSync(tsLedger);
    writeFileSync(tsLedger, before);
    const calls = gitCalls();
    const spawn = t.mock.method(child, "spawnSync");
    syncBuiltinESMExports();
    const result = runReviewRoundCommand(argv, { cwd, env });
    const after = readFileSync(tsLedger);
    writeFileSync(tsLedger, before);
    spawn.mock.restore();
    syncBuiltinESMExports();
    if (holdShortRef) {
      // #3391: unverified short refs hold before writing rather than appending an unverified row.
      assert.equal(py.rc, 0, py.stdout);
      assert.equal(result.status, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, 3);
      assert.equal(result.stderr, "");
      assert.ok(result.stdout.includes("names no verified repository"), result.stdout);
      assert.deepEqual(after, before);
    } else if (reason === undefined) {
      assert.equal(result.status, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, py.rc);
      assert.equal(result.stdout, py.stdout);
      assert.deepEqual(after, expected);
    } else {
      assert.deepEqual(result, { status: "defer", reason }, JSON.stringify({ ref, args, result }));
      assert.equal(spawn.mock.callCount(), 0);
      assert.deepEqual(gitCalls(), calls);
      assert.deepEqual(after, before);
    }
    return py;
  }
  return { base, head, git, seed, rows, compare, cwd, flags, env, tsLedger };
}

for (const prior of [
  "x/pull/%31",
  "x/pull/./%31",
  "x/issues/%31",
  "x/pull/%30%31",
  "x/pulls/%31/files",
  "x/pull/%31?a=b",
  "x-pull-%31-files",
]) {
  void test("ID21 percent escape in " + prior, async (t) => {
    const { seed, compare } = setup(t);
    seed(prior);
    const control = prior === "x-pull-%31-files";
    for (const ref of [forge, url, "PR-1", "#1", "1"])
      for (const mode of modes)
        await t.test(ref + " " + mode[0], () => {
          const reason = ref === url ? "--ref URL needs argparse" : mixed;
          const hold = control && mode[0] === "--self" && ["PR-1", "#1", "1"].includes(ref);
          const py = compare(ref, mode, control ? undefined : reason, hold);
          if (!control) {
            assert.equal(py.rc, 3);
            assert.ok(py.stdout.includes("inspect identity"), py.stdout);
          }
        });
  });
}

const review = {
  event: "review-round",
  repo: "widget",
  result: "clean",
  run_id: "prior",
  ref: "other-lbl",
};
for (const claim of ["acme/widget#1", "a/pull/%31"]) {
  void test("ID22 claim " + claim, (t) => {
    const { rows, compare } = setup(t);
    rows({
      ...review,
      ref_identity: { version: 1, kind: "unverified", item_kind: "unknown", item_id: "", claim },
    });
    for (const mode of modes)
      assert.ok(compare(forge, mode, mixed).stdout.includes("inspect identity"));
  });
}
for (const path of ["./feat-x", "/tmp/feat-x", "~u/feat-x", "C:\\feat-x"]) {
  void test("ID23 local basename " + path, (t) => {
    const { rows, compare } = setup(t);
    rows({ ...review, ref_identity: local(path) });
    for (const mode of modes)
      assert.ok(compare("feat-x", mode, mixed).stdout.includes("inspect identity"));
  });
}
const longUrl = "https://github.com/acme/" + "a".repeat(50) + "/pull/1";
for (const [name, row, ref, reason] of [
  ["ID23 overlapping routes", { ref: "a-pull-pull-1" }, forge, mixed],
  ["ID24 spelling", { ref: "feat/x" }, "feat-x", mixed],
  [
    "ID24 URL prefix",
    { ref: "https:-github.com-acme-" + "a".repeat(41) },
    longUrl,
    "unverified review history",
  ],
  [
    "ID24 prefix across labels",
    { ref: "github.com-acme-" + "a".repeat(48) },
    "github.com/acme/" + "a".repeat(50) + "#1",
    mixed,
  ],
  ["ID24 escalate", { event: "escalate", ref: "feat/x" }, "feat/x", undefined],
] as const) {
  void test(name, (t) => {
    const { rows, compare } = setup(t);
    rows({ ...review, ...row });
    for (const mode of modes) compare(ref, mode, reason);
  });
}

for (const order of ["forward", "reverse", "empty"]) {
  void test("ID25 slash plan " + order, (t) => {
    const { base, head, git, rows, compare } = setup(t);
    git("update-ref", "refs/remotes/origin/main", base);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git("commit", "--allow-empty", "-m", "extend");
    const tip = git("rev-parse", "HEAD");
    const plan = {
      repo: "widget",
      ref: "plan-x",
      ref_identity: local("plan/x"),
      base,
      head: order === "empty" ? base : head,
    };
    const impl = { ...plan, event: "implementation", run_id: "i1" };
    const round = { ...review, ...plan };
    if (order === "reverse") rows(round, impl);
    else rows(impl, round);
    for (const ref of [forge, "PR-1"]) {
      const args =
        ref === forge ? ["--cap", "--base", base, "--head", tip] : ["--self", "--run-id", "next"];
      const py = compare(ref, args, undefined, order !== "forward" && ref === "PR-1");
      if (order === "forward")
        assert.ok(py.stdout.includes("local plan plan/x overlaps"), py.stdout);
    }
  });
}
for (const key of [
  "parent_row_id",
  "amendment_of",
  "amends",
  "parent_digest",
  "parent_conflict",
  "disputed_authorship",
  "author_conflict",
  "obligation",
  "obligations",
  "disappearing_obligation",
]) {
  void test("ID25 same label " + key, (t) => {
    const { rows, compare } = setup(t);
    rows({ ...review, [key]: "value" });
    for (const mode of modes) compare(review.ref, mode);
  });
}
for (const key of ["ref", "local_id", "claim", "item_id"]) {
  void test("ID25 non-ASCII " + key, (t) => {
    const { rows, compare } = setup(t);
    rows({
      ...review,
      ...(key === "ref"
        ? { ref: "café" }
        : { ref_identity: { ...local(review.ref), [key]: "café" } }),
    });
    for (const mode of modes)
      compare(review.ref, mode, key === "ref" ? undefined : "local ref collision");
  });
}

for (const pointer of ["parent_row_id", "amendment_of", "amends", "parent_digest", "none"]) {
  void test("ID25 cross-label parent " + pointer, (t) => {
    const { cwd, flags, env, tsLedger, rows, compare } = setup(t);
    const first = runPython(cwd, ["--ref", forge, "--self", "--run-id", "s0", ...flags], env);
    assert.equal(first.rc, 0, first.stdout);
    const line = readFileSync(tsLedger, "utf8");
    const digest = child
      .execFileSync(
        "python3",
        [
          "-B",
          "-c",
          "import json, sys, orch_identity_corrections as c; print(c.digest(json.load(sys.stdin)))",
        ],
        {
          cwd: new URL("../../../../skills/agent-orchestration/scripts/", import.meta.url),
          input: line,
          encoding: "utf8",
        },
      )
      .trim();
    rows(JSON.parse(line) as object, {
      ...review,
      ref: "unrelated-lbl",
      run_id: "r1",
      ref_identity: {
        version: 1,
        kind: "unverified",
        item_kind: "unknown",
        item_id: "",
        claim: "",
      },
      ...(pointer === "none" ? {} : { [pointer]: digest }),
    });
    const py = compare(
      forge,
      ["--self", "--run-id", "s1"],
      pointer === "none" ? undefined : history,
    );
    if (pointer === "none") assert.equal(py.rc, 0, py.stdout);
    else {
      assert.equal(py.rc, 3, py.stdout);
      assert.ok(py.stdout.includes("inspect identity"), py.stdout);
    }
  });
}
