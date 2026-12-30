import assert from "node:assert/strict";
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { makeBox, makeRepo, NOW, pinUuid, runPython } from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const forge = "github.com/acme/widget#42";
const self = ["--self", "--run-id", "s1"];
const json = (row: object) => JSON.stringify(row) + "\n";
function fixture(seed = "") {
  const { cwd, base, head, git } = makeRepo();
  const { tsLedger, assets, env, gitCalls } = makeBox(
    "preferences:\n  review:\n    max_rounds: 1\n    on_cap: ask\n",
    seed,
  );
  const round = [
    "--result",
    "clean",
    "--run-id",
    "r1",
    "--base",
    base,
    "--head",
    head,
    "--evidence",
    "ev",
  ];
  function probe(ref: string, mode: string[], dir = cwd, workDir = cwd) {
    const argv = [
      "--ref",
      ref,
      ...mode,
      "--repo-dir",
      dir,
      "--assets",
      assets,
      "--ledger",
      tsLedger,
      "--now",
      NOW,
    ];
    const before = readFileSync(tsLedger);
    const py = runPython(workDir, argv, env);
    const bytes = readFileSync(tsLedger);
    writeFileSync(tsLedger, before);
    const calls = gitCalls();
    const result = runReviewRoundCommand(argv, {
      cwd: workDir,
      env: { ...env, AO_ALLOW_PYTHON: "0" },
    });
    const after = readFileSync(tsLedger);
    const spawned = gitCalls();
    const parity = () => {
      assert.equal(result.status, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, py.rc);
      assert.equal(result.stdout, py.stdout);
      assert.deepEqual(after, bytes);
    };
    const defer = (reason: string, allowGit = false) => {
      assert.deepEqual(
        result,
        { status: "defer", reason },
        py.stdout + " " + JSON.stringify(result),
      );
      if (!allowGit) assert.deepEqual(spawned, calls);
      assert.deepEqual(after, before);
    };
    return { py, bytes, before, parity, defer };
  }
  return { cwd, probe, round, tsLedger, git };
}
for (const kind of [
  "missing run",
  "self result",
  "repo name",
  "missing directory",
  "skill version",
  "blank ref",
]) {
  void test("BOM admission order: " + kind, (t) => {
    pinUuid(t);
    const { cwd, probe } = fixture("\ufeff\n");
    if (kind === "skill version")
      appendFileSync(join(cwd, "AGENTS.md"), "- Skill-version: >=99.0.0\n");
    const mode =
      kind === "missing run"
        ? ["--self"]
        : kind === "self result"
          ? [...self, "--result", "clean"]
          : kind === "repo name"
            ? [...self, "--repo-name", "bad/repo"]
            : self;
    const p = probe(
      kind === "blank ref" ? "" : forge,
      mode,
      kind === "missing directory" ? join(cwd, "absent") : cwd,
    );
    assert.equal(p.py.rc, kind === "blank ref" ? 0 : kind === "skill version" ? 3 : 1, p.py.stdout);
    if (kind === "blank ref") {
      assert.ok(p.bytes.length > p.before.length);
      p.defer("malformed review ledger");
    } else {
      assert.deepEqual(p.bytes, p.before);
      if (kind === "skill version") p.defer("an outdated install holds with the update command");
      else if (kind === "missing directory") p.defer("realpath of a missing directory");
      else p.parity();
    }
  });
}
const routes = ["pull", "pulls", "pull-requests", "issues", "merge_requests"];
for (const ref of [
  "item",
  "item-",
  "a/PULL/1",
  "a/pull/./1",
  "a-pull-1",
  "a/pull-x",
  "a/pull-1",
  "fix pull 1",
  "a" + " ".repeat(62) + "b",
  "A/PULL/1",
  "A/PULL/./1",
  "fix/handle-issues-12",
  "feature/auto-pull-requests-5",
  "a/b-pull-1",
  "x/y-merge_requests-3",
  "docs/fix-pull-1-files",
  "fix/x-pull-abc",
  "github.com/acme/widget-pull-1",
  ...routes.map((r) => "a/" + r + "/1"),
  "foo/pull",
  "foo/pull/",
  "foo@bar",
  "foo?bar",
]) {
  void test("ID18 local spelling " + ref, (t) => {
    pinUuid(t);
    const { probe, tsLedger } = fixture();
    const first = probe(ref, self);
    first.parity();
    writeFileSync(tsLedger, first.bytes);
    probe(ref, ["--self", "--run-id", "s2"]).parity();
    writeFileSync(
      tsLedger,
      json({ event: "review-round", repo: "widget", ref: "1", run_id: "old", result: "clean" }),
    );
    const cap = probe(ref, ["--cap"]);
    if (
      ref.includes("-pull-1") ||
      routes.some((route) => ref.toLowerCase().includes("/" + route + "/") && ref.endsWith("1"))
    )
      cap.defer("mixed review ref spellings");
    else cap.parity();
  });
}
for (const tail of [
  ...routes.map((r) => "/" + r + "/42"),
  ...routes.map((r) => "-" + r + "-42"),
  "-pull-42-files",
  "-pull-42-commits",
]) {
  void test("legacy forge item " + tail, (t) => {
    pinUuid(t);
    const raw = tail.startsWith("/");
    const ref = (raw ? "https://github.com/acme/widget" : "https:-github.com-acme-widget") + tail;
    const local = tail === "/pull/42";
    const { probe } = fixture(
      json({
        event: tail === "/issues/42" ? "retro-upstream" : "self-review",
        repo: local ? "widget" : "other",
        ref,
        run_id: "old",
      }),
    );
    const p = probe(forge, self);
    if (local) {
      assert.ok(p.py.stdout.includes("advisory:"), p.py.stdout);
      assert.ok(p.bytes.includes("ref_shadow"));
      p.parity();
    } else if (!raw) {
      assert.equal(p.py.rc, 0, p.py.stdout);
      assert.ok(p.bytes.length > p.before.length);
      p.parity();
    } else {
      assert.equal(p.py.rc, 3, p.py.stdout);
      assert.deepEqual(p.bytes, p.before);
      p.defer("cross-project ref requires Python admission", true);
    }
  });
}
for (const field of ["row_digest", "cap_cycle"]) {
  void test("unported history: " + field, (t) => {
    pinUuid(t);
    const { probe } = fixture(
      json({
        event: field === "row_digest" ? "identity-correction" : "review-round",
        repo: "widget",
        ref: forge,
        [field]: "id",
      }),
    );
    const p = probe(forge, self);
    if (field === "cap_cycle") p.parity();
    else p.defer("unported review history");
  });
}
for (const ref of ["feature/x", "x".repeat(64)]) {
  void test("legacy local label: " + ref, () => {
    const { probe } = fixture(
      json({ event: "self-review", repo: "widget", ref: ref.replace("/", "-"), run_id: "old" }),
    );
    probe(ref, self).defer("local ref collision");
  });
}
void test("forge cap appends the same verified identity as Python", (t) => {
  pinUuid(t);
  const { probe, round, tsLedger } = fixture();
  const prior = probe(forge, round);
  assert.equal(prior.py.rc, 0, prior.py.stdout);
  writeFileSync(tsLedger, prior.bytes);
  const cap = probe(forge, ["--cap"]);
  assert.equal(cap.py.rc, 0, cap.py.stdout);
  assert.ok(cap.bytes.subarray(cap.before.length).includes("review-cap"));
  cap.parity();
});
void test("a pull URL cannot inherit another proof route", () => {
  const { probe } = fixture(
    json({
      event: "self-review",
      repo: "widget",
      ref: "https:-github.com-acme-widget-pull-42",
      run_id: "old",
      ref_identity: {
        version: 1,
        kind: "pr",
        authority: "github.com",
        repo_path: "acme/widget",
        item_id: "42",
        proof: { fetch: "github.com/acme/widget", route: "pulls" },
      },
    }),
  );
  probe("https://github.com/acme/widget/pull/42", self).defer("unverified review history");
});
for (const prior of ["acme/widget#feat-x", "a-pull-feat-x", "a/pull/feat-x"]) {
  void test("ID19 prior " + prior, () => {
    const { probe } = fixture(
      json({ event: "review-round", ref: prior, repo: "widget", run_id: "old", result: "clean" }),
    );
    for (const mode of [self, ["--cap"]]) {
      const p = probe("feat-x", mode);
      assert.equal(p.py.rc, 3, p.py.stdout);
      assert.ok(p.py.stdout.includes("inspect identity"), p.py.stdout);
      p.defer("mixed review ref spellings");
    }
  });
}
for (const field of ["item_id", "local_id"]) {
  void test("ID19 witness " + field, () => {
    const { probe } = fixture(
      json({
        event: "self-review",
        ref: "other",
        repo: "widget",
        ref_identity: { [field]: "feat-x" },
      }),
    );
    probe("feat-x", self).defer("mixed review ref spellings");
  });
}
for (const ref of [
  "feat-x",
  "feat/x",
  "fix login",
  "item-7",
  "fix/x-pulls",
  "fix/x-issue-12",
  "Feature-X",
  "a-pull",
  "pull-1",
  "ITEM",
]) {
  void test("ID18 native " + ref, (t) => {
    pinUuid(t);
    const { probe, round, tsLedger } = fixture();
    for (const mode of [self, ["--self", "--run-id", "s2"], ["--cap"]]) {
      if (mode[0] === "--cap") {
        writeFileSync(tsLedger, "");
        const seed = probe(ref, round);
        assert.equal(seed.py.rc, 0, seed.py.stdout);
        writeFileSync(tsLedger, seed.bytes);
      }
      const p = probe(ref, mode);
      assert.equal(p.py.rc, 0, p.py.stdout);
      assert.ok(!p.py.stdout.includes("advisory:") && !p.bytes.includes("ref_shadow"));
      p.parity();
    }
  });
}
for (const ref of [
  "a-pull-pull-42",
  "a-PULL-42",
  "a/pull/./42",
  "a/PULL/42",
  "a/pull/17/issues/42",
]) {
  void test("route marker in prior label: " + ref, () => {
    const { probe } = fixture(json({ event: "self-review", repo: "widget", ref, run_id: "old" }));
    probe(forge, self).defer("mixed review ref spellings");
  });
}
void test("non-ASCII local label preserves the raw identity", (t) => {
  pinUuid(t);
  fixture().probe("café", self).parity();
});
void test("cap bypasses target inspection before a malformed ledger hold", () => {
  const { probe, round } = fixture("\ufeff\n");
  const p = probe("topic", ["--cap", ...round.slice(4, 8)]);
  assert.equal(p.py.rc, 3, p.py.stdout);
  p.parity();
});
void test("invalid policy name cannot supply a held repository", () => {
  const { cwd, probe, git } = fixture("\ufeff\n");
  git("remote", "remove", "origin");
  writeFileSync(join(cwd, "AGENTS.md"), "## Orchestration\n- Repo-name: bad/repo\n");
  const dir = join(cwd, "..", "wt-topic");
  renameSync(cwd, dir);
  const p = probe("topic", self, dir, dir);
  assert.equal(p.py.rc, 1, p.py.stdout);
  p.parity();
});

for (const mode of [["--cap"], self]) {
  void test("padded ref with a spent round defers before writes " + mode[0], () => {
    const { probe } = fixture(
      json({
        event: "review-round",
        repo: "widget",
        ref: "feat-1",
        run_id: "old",
        result: "clean",
      }),
    );
    const result = probe("  feat-1  ", mode);
    assert.equal(result.py.rc, 3, result.py.stdout);
    assert.ok(result.py.stdout.includes("inspect identity"), result.py.stdout);
    result.defer("unported review history");
  });
}
