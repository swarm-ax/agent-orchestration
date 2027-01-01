import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";

import { ref, findings, setup } from "./full-range-fixture.process.test.ts";
import { cleanRow } from "./node-compositor-fixture.test.ts";

const four = '- Review-options: {"max_rounds":4}\n';
void test("R2 implementation receipt requires a qualified clean review even at low risk", (t) => {
  const { base, commit, first, run } = setup(t, four);
  const head = commit("tip");
  const wide = cleanRow(ref, base, head, "wide");
  const author = {
    event: "implementation",
    ref,
    repo: "demo",
    base,
    head,
    role: "implementer",
    provider: "prov-a",
    model: "alpha-one",
    family: "alpha",
    effort: "high",
  };
  const { actual, py } = run([
    author,
    wide,
    { ...first, ...findings },
    { ...wide, run_id: "late" },
  ]);
  assert.equal(py.exitCode, 3, py.stdout);
  assert.ok(py.stdout.includes("review findings: one"), py.stdout);
  assert.deepEqual(actual, { status: "defer", reason: "review qualification" });
});
void test("R2 shallow history cannot carry a matching tree", (t) => {
  const { git, first, run, base, repo } = setup(t);
  git("commit", "--allow-empty", "-qm", "carry");
  writeFileSync(repo + "/.git/shallow", base + "\n");
  const { actual, py } = run([first]);
  assert.equal(py.exitCode, 3, py.stdout);
  assert.deepEqual(actual, { status: "defer", reason: "shallow history" });
});
void test("R2 prior head order ignores the same head reviewed on another base", (t) => {
  const { base, head, commit, parity } = setup(t, four);
  const older = commit("older"),
    prior = commit("prior");
  commit("tip");
  parity(
    [
      cleanRow(ref, base, older, "one"),
      cleanRow(ref, base, prior, "two"),
      cleanRow(ref, head, older, "three"),
    ],
    3,
    base,
    "--delta-from " + prior,
  );
});
void test("R2 nonlinear delta with unresolved findings defers even without chaining", (t) => {
  const { first, git, commit, run } = setup(
    t,
    '- Review-options: {"chain_automatic_merges":false}\n',
  );
  git("checkout", "-qb", "side");
  const side = commit("side");
  git("checkout", "-q", "feat");
  commit("more");
  git("merge", "-q", "--no-ff", side, "-m", "merge");
  const { actual, py } = run([{ ...first, ...findings }]);
  assert.equal(py.exitCode, 3, py.stdout);
  assert.equal(actual.status, "defer");
});
void test("R2 one different base replaces all inherited delta commands", (t) => {
  const { base, head, commit, first, parity } = setup(t, four);
  const mid = commit("mid"),
    tip = commit("tip");
  parity(
    [
      cleanRow(ref, base, tip, "wide"),
      { ...first, ...findings },
      { ...cleanRow(ref, head, mid, "inner"), ...findings },
    ],
    3,
    base,
    "review findings:",
  );
});

for (const author of [true, false]) {
  const select = { event: "select", ref, repo: "demo", role: "implementer" };
  const disqualified = author ? {} : { model: "unknown", implementer: "alpha-one" };
  void test("R3 stale review defers before locking, author=" + String(author), (t) => {
    const { first, commit, run } = setup(t);
    commit("tip");
    const { actual } = run([
      ...(author ? [{ ...select, run_id: "one" }] : []),
      { ...first, ...disqualified },
    ]);
    assert.deepEqual(actual, { status: "defer", reason: "prior reviewed base" });
  });
  void test(
    "R3 ineligible late review cannot hide intermediate coverage, author=" + String(author),
    (t) => {
      const { base, first, commit, run } = setup(t, '- Review-options: {"max_rounds":5}\n');
      const mid = commit("mid"),
        tip = commit("tip");
      const wide = cleanRow(ref, base, tip, "wide");
      const { actual } = run([
        ...(author ? [{ ...select, run_id: "late" }] : []),
        wide,
        { ...first, ...findings },
        cleanRow(ref, base, mid, "middle"),
        { ...wide, run_id: "late", role: "reviewer", ...disqualified },
      ]);
      assert.deepEqual(actual, { status: "defer", reason: "intermediate review" });
    },
  );
}

for (const amendment of ["role", "result", "head"])
  void test("classify amended full round before locking: " + amendment, (t) => {
    const { base, first, commit, run } = setup(t, '- Review-options: {"max_rounds":6}\n');
    const mid = commit("mid"),
      tip = commit("tip");
    const wide = { ...cleanRow(ref, base, tip, "wide"), role: "reviewer" };
    const late = { ...wide, run_id: "late" };
    const update =
      amendment === "role"
        ? { role: "implementer" }
        : amendment === "result"
          ? findings
          : { head: mid };
    const { actual } = run([
      wide,
      { ...first, ...findings },
      cleanRow(ref, base, mid, "middle"),
      late,
      { ...late, ...update },
    ]);
    assert.deepEqual(actual, {
      status: "defer",
      reason: amendment === "role" ? "review qualification" : "intermediate review",
    });
  });

for (const risk of ["low", "medium", "high"])
  for (const role of ["implementer", "orchestrator", undefined, "reviewer"]) {
    void test("exact clean qualification: " + risk + " " + String(role), (t) => {
      const { args, base, first, commit, run } = setup(t, four);
      args[args.indexOf("low")] = risk;
      const head = commit("tip");
      const wide = cleanRow(ref, base, head, "wide");
      const model = { provider: "prov-a", model: "alpha-one", family: "alpha", effort: "high" };
      const author = {
        ...model,
        event: "implementation",
        ref,
        repo: "demo",
        base,
        head,
        role: "implementer",
      };
      const { actual, py, saved, expected } = run([
        ...(role === "reviewer" ? [author] : []),
        wide,
        { ...first, ...findings },
        { ...wide, ...model, run_id: "late", role },
      ]);
      assert.notEqual(py.exitCode, 2, py.stderr);
      if (risk !== "high" && (role === undefined || role === "orchestrator")) {
        assert.equal(py.exitCode, 0, py.stdout);
        assert.deepEqual(actual, { status: "handled", ...py });
        assert.ok(expected);
        assert.deepEqual(saved, expected);
      } else assert.deepEqual(actual, { status: "defer", reason: "review qualification" });
    });
  }

for (const risk of ["low", "medium", "high"])
  void test("same-family review with elevated reviewer floor at " + risk, (t) => {
    const { args, base, first, commit, run } = setup(t, four);
    args[args.indexOf("low")] = risk;
    const head = commit("tip");
    const wide = cleanRow(ref, base, head, "wide");
    const author = {
      ref,
      repo: "demo",
      base,
      head,
      role: "implementer",
      provider: "prov-a",
      model: "alpha-one",
      family: "alpha",
      effort: "high",
    };
    const { actual, py } = run([
      { ...author, event: "implementation" },
      { ...author, event: "select", complexity: "complex" },
      wide,
      { ...first, ...findings },
      { ...wide, run_id: "late", role: "reviewer", model: "alpha-two", family: "alpha" },
    ]);
    assert.notEqual(py.exitCode, 2, py.stderr);
    assert.deepEqual(actual, { status: "defer", reason: "review qualification" });
  });
