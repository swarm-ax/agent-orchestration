import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { makeBox, makeRepo, NOW, pinUuid, runPython } from "./cra5a-fixtures.process.test.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const forge = "github.com/acme/widget#42";
const self = ["--self", "--run-id", "s1"];
const json = (row: object) => JSON.stringify(row) + "\n";
function fixture(seed = "") {
  const { cwd, base, head } = makeRepo();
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
  function probe(ref: string, mode: string[], dir = cwd) {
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
    const py = runPython(cwd, argv, env);
    const bytes = readFileSync(tsLedger);
    writeFileSync(tsLedger, before);
    const calls = gitCalls();
    const result = runReviewRoundCommand(argv, { cwd, env });
    const after = readFileSync(tsLedger);
    const spawned = gitCalls();
    const parity = () => {
      assert.equal(result.status, "handled", JSON.stringify(result));
      assert.equal(result.exitCode, py.rc);
      assert.equal(result.stdout, py.stdout);
      assert.deepEqual(after, bytes);
    };
    const defer = (reason: string) => {
      assert.deepEqual(
        result,
        { status: "defer", reason },
        py.stdout + " " + JSON.stringify(result),
      );
      assert.deepEqual(spawned, calls);
      assert.deepEqual(after, before);
    };
    return { py, bytes, before, parity, defer };
  }
  return { cwd, probe, round, tsLedger };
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
  ...routes.map((r) => "a/" + r + "/1"),
  "foo/pull",
  "foo/pull/",
  "foo@bar",
  "foo?bar",
]) {
  void test("ambiguous local history: " + ref, (t) => {
    pinUuid(t);
    const { probe, round, tsLedger } = fixture();
    const first = probe(ref, self);
    assert.equal(first.py.rc, 0, first.py.stdout);
    first.parity();
    const second = probe(ref, ["--self", "--run-id", "s2"]);
    assert.ok(second.py.stdout.includes("1/2"), second.py.stdout);
    assert.ok(second.bytes.length > second.before.length);
    writeFileSync(tsLedger, "");
    const prior = probe(ref, round);
    assert.equal(prior.py.rc, 0, prior.py.stdout);
    writeFileSync(tsLedger, prior.bytes);
    const cap = probe(ref, ["--cap"]);
    assert.equal(cap.py.rc, 3, cap.py.stdout);
    assert.deepEqual(cap.bytes, cap.before);
    second.defer("local ref collision");
    cap.defer("local ref collision");
  });
}
for (const tail of [
  ...routes.map((r) => "/" + r + "/42"),
  ...routes.map((r) => "-" + r + "-42"),
  "-pull-42-files",
  "-pull-42-commits",
]) {
  void test("legacy forge item " + tail, () => {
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
    } else if (!raw) {
      assert.equal(p.py.rc, 0, p.py.stdout);
      assert.ok(p.bytes.length > p.before.length);
    } else {
      assert.equal(p.py.rc, 3, p.py.stdout);
      assert.deepEqual(p.bytes, p.before);
    }
    p.defer("mixed review ref spellings");
  });
}
for (const field of ["row_digest", "cap_cycle", "adjudication_ids"]) {
  void test("unported history: " + field, () => {
    const { probe } = fixture(
      json({
        event: field === "row_digest" ? "identity-correction" : "review-round",
        repo: "widget",
        ref: forge,
        [field]: field === "adjudication_ids" ? ["id"] : "id",
      }),
    );
    probe(forge, self).defer("unported review history");
  });
}
for (const ref of ["feature/x", "x".repeat(64)]) {
  void test("legacy local label: " + ref, () => {
    const { probe } = fixture(
      json({ event: "self-review", repo: "widget", ref: ref.replace("/", "-"), run_id: "old" }),
    );
    probe(ref, self).defer(ref.length === 64 ? "unsupported review ref" : "local ref collision");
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
