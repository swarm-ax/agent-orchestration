import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { fingerprint } from "./entry.ts";
import { fixture, target, label, owner, map } from "./legacy-fixture.test.ts";
const unverified = { version: 1, kind: "unverified", item_id: "7" };
const UNPROVED = { status: "defer", reason: "unverified ref identity" };
const local = { version: 1, kind: "local", external: "unverified" };
void test("owner association admits pre-identity rounds and defers stored identities without changing the ledger", (t) => {
  const { row, run, invoke, receipt } = fixture(t);
  // Python compares a stored identity, admits the round and prints the difference.
  for (const ref_identity of [unverified, { ...unverified, item_id: "" }, local]) {
    assert.deepEqual(invoke([{ ...row, ref_identity }]), UNPROVED);
    assert.ok(!fs.existsSync(receipt));
  }
  const res = run([row]);
  assert.equal(res.exitCode, 0, res.stdout);
  assert.ok(fs.existsSync(receipt));
});
for (const repo of ["old", "demo"]) {
  void test("legacy association requires the canonical ledger name: " + repo, (t) => {
    const { row, compare, receipt } = fixture(t);
    const result = compare([{ ...row, repo }], { [target]: { ...owner, repo } });
    assert.equal(result.exitCode, repo === "old" ? 3 : 0);
    assert.equal(fs.existsSync(receipt), repo === "demo");
  });
}
void test("a legacy label without an association follows the Python recovery path", (t) => {
  const { row, deferred } = fixture(t);
  deferred([row], {});
});
void test("H1: unassociated reviews follow the identity recovery path", (t) => {
  const { row, held, invoke, deferred } = fixture(t);
  const selection = { event: "select", role: "implementer", ...owner, run_id: "author" };
  deferred([selection, row], {});
  for (const ref_identity of [unverified, null])
    assert.deepEqual(invoke([selection, { ...row, ref_identity }], {}), UNPROVED);
  deferred([{ ...selection, run_id: "rev" }, row], {});
  deferred([{ ...row, repo: "other" }], {});
  deferred([{ ...row, result: "findings" }], {});
  const cleanFixture = fixture(t);
  cleanFixture.deferred([cleanFixture.row], {});
  assert.equal(cleanFixture.compare([cleanFixture.row]).exitCode, 0);
  deferred(
    [
      row,
      { ...row, ref: target, run_id: "self" },
      { event: "complete", repo: "demo", role: "implementer", run_id: "self", ref: target },
    ],
    {},
  );
  for (const change of [
    { dirty: true },
    { base: row.head },
    { head: row.base },
    { run_id: "x\ny" },
    { evidence: [] },
  ])
    deferred([{ ...row, ...change }], {});
  assert.doesNotMatch(
    held([{ ...row, ref: "#8" }], {}),
    pythonRegex("legacy_item_refs|legacy review:"),
  );
  assert.doesNotMatch(held([], {}), pythonRegex("legacy_item_refs"));
});
void test("H2: only base assets can grant an association", (t) => {
  const { deferred, row } = fixture(t, "- legacy_item_refs: " + JSON.stringify(map) + "\n");
  assert.match(
    fixture(t).held([row], map, "overlay"),
    pythonRegex("put preferences.review.legacy_item_refs in base assets.yaml"),
  );
  deferred([row], {});
});
void test("H3 H5 H12: validate all targets, scope and unique labels", (t) => {
  const { deferred, python, row } = fixture(t);
  const other = "github.com/org/demo#8";
  for (const refs of [
    false,
    { bad: owner },
    { ...map, [other]: owner },
    { ...map, [other]: { ...owner, ref: "org.demo#7" } },
    { ...map, ["github.com/ORG/demo.git#7"]: { ...owner, ref: "x" } },
    { [target]: { ...owner, x: 1 } },
    { [target]: { ...owner, repo: "a/b" } },
    ...[
      "#8",
      "PR-8",
      target,
      "https://github.com/org/other/pull/7",
      "",
      "current-task",
      "x\ny",
    ].map((ref) => ({ [target]: { ...owner, ref } })),
  ]) {
    deferred([row], refs);
    const { expected } = python([row]);
    assert.equal(expected.exitCode, 3);
    assert.match(expected.stdout, pythonRegex("repair preferences.review.legacy_item_refs"));
  }
});
void test("H4: repository and label must match exactly after alias resolution", (t) => {
  const { held, row, deferred } = fixture(t);
  assert.match(
    held([row], { [target]: { ...owner, repo: "other" } }),
    pythonRegex("use the ledger repository"),
  );
  deferred([{ ...row, repo: "other" }]);
  deferred([{ ...row, ref: "org-demo#7" }]);
});
void test("H6 H7: a verified, malformed or contradictory identity defers before the lock", (t) => {
  const { invoke, row, path } = fixture(t);
  for (const ref_identity of [
    null,
    [],
    {},
    { ...unverified, kind: "forge" },
    { version: 1, kind: "local" },
    { ...unverified, item_id: "8" },
    { ...unverified, claim: "org/other" },
    { ...unverified, item_id: 7 },
    { ...unverified, version: 2 },
    { ...local, item_id: "8" },
  ])
    assert.deepEqual(invoke([{ ...row, ref_identity }]), UNPROVED);
  assert.ok(!fs.existsSync(join(dirname(path), ".reviews.lock.sqlite")));
});
void test("H8 H11: exact clean range, row shape, evidence and raw provenance required", (t) => {
  const { deferred, row, invoke } = fixture(t);
  for (const change of [{ head: row.base }, { base: row.head }, { base: null }])
    assert.equal(invoke([{ ...row, ...change }]).status, "defer");
  for (const change of [
    { dirty: true },
    { evidence: [] },
    { evidence: undefined },
    { report: "bad report" },
    { resolves: null },
    { delta_from: row.base },
    { candidate_sha256: row.head },
  ])
    deferred([{ ...row, ...change }]);
  const injected = invoke([{ ...row, _adjudications: [] }]);
  assert.deepEqual(injected, { status: "defer", reason: "cap history" });
});
void test("H9: author runs on either label and high-risk family policy still apply", (t) => {
  const { held, row } = fixture(t);
  for (const ref of [target, label])
    for (const event of ["select", "complete"])
      held([row, { event, repo: "demo", role: "orchestrator", ref, run_id: "rev" }]);
  for (const ref of [target, label]) {
    const fx = fixture(t);
    assert.equal(
      fx.compare([
        fx.row,
        { event: "implementation", repo: "demo", role: "orchestrator", ref, run_id: "rev" },
      ]).exitCode,
      0,
    );
  }
  held([row], map, "base", "high");
});
void test("H10: legacy blockers survive a clean canonical review, gate records association", (t) => {
  const { held, invoke, row, path } = fixture(t);
  const cap = { ...row, event: "review-cap", decision: "close-and-redesign" };
  const capped = invoke([cap, { ...row, ref: target, run_id: "second" }]);
  assert.deepEqual(capped, { status: "defer", reason: "cap legacy association" });
  assert.ok(!fs.existsSync(path + ".reviews.lock.sqlite"));
  for (const extra of [
    { result: "findings", findings: { correctness: 1 } },
    { unexecuted: ["integration"] },
  ]) {
    held([
      { ...row, ...extra },
      { ...row, ref: target, run_id: "second" },
    ]);
    assert.ok(fs.readFileSync(path + ".gates.json", "utf8").includes(fingerprint(owner)));
  }
});

void test("H9: exact implementation receipts on both labels enable only independent high-risk reviews", (t) => {
  const { row, compare, held } = fixture(t);
  const author = {
    event: "implementation",
    repo: "demo",
    base: row.base,
    head: row.head,
    role: "implementer",
    model: "alpha-one",
    family: "alpha",
    provider: "prov-a",
    effort: "high",
  };
  const review = {
    ...row,
    role: "reviewer",
    model: "beta-one",
    family: "beta",
    provider: "prov-b",
    effort: "high",
    implementer: "alpha-one",
    author_family: "alpha",
    relation: "cross-family",
  };
  for (const ref of [target, label]) {
    const res = compare([{ ...author, ref }, review], map, "base", "high");
    assert.equal(res.exitCode, 0, res.stdout);
    assert.ok(res.stdout.includes("cross-family"), res.stdout);
  }
  held(
    [
      { ...author, ref: label },
      {
        ...review,
        model: "alpha-one",
        family: "alpha",
        provider: "prov-a",
        relation: "same-family",
      },
    ],
    map,
    "base",
    "high",
  );
  for (const ref of [target, label]) {
    const telemetry = { component: "skill:agent-orchestration" };
    for (const [tagImpl, tagRev] of [
      [true, false],
      [false, true],
      [true, true],
    ] as const) {
      const fx = fixture(t);
      const impl = {
        ...author,
        ref,
        base: fx.row.base,
        head: fx.row.head,
        run_id: "rev",
        ...(tagImpl ? telemetry : {}),
      };
      const rev = {
        ...review,
        ref,
        base: fx.row.base,
        head: fx.row.head,
        run_id: "rev",
        ...(tagRev ? telemetry : {}),
      };
      const res = fx.compare([impl, rev], map, "base", "high");
      assert.equal(res.exitCode, 3, res.stdout);
      assert.equal(fs.existsSync(fx.receipt), false);
    }
  }
});

void test("H10: replaying the same legacy run cannot hide findings", (t) => {
  const { deferred, row } = fixture(t);
  deferred([{ ...row, result: "findings", finding_classes: { correctness: 1 } }, row]);
});

void test("E2: a legacy blocker appended after reading the snapshot invalidates approval", (t) => {
  const { row, invoke, path } = fixture(t);
  const open = fs.openSync;
  let appended = false;
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    if (!appended && args[0] === path + ".reviews.lock.sqlite") {
      appended = true;
      const cap = { ...owner, event: "review-cap", decision: "close-and-redesign" };
      fs.appendFileSync(path, JSON.stringify(cap) + "\n");
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  const result = invoke([row]);
  assert.ok(appended);
  assert.ok(!fs.existsSync(path + ".reviews.lock.sqlite"));
  assert.deepEqual(result, { status: "defer", reason: "cap legacy association" });
});

for (const ref of ["org/demo#7", "https://github.com/org/demo/pull/7"]) {
  void test("checkout comparison for mapped " + ref, (t) => {
    const { row, compare } = fixture(t);
    const result = compare([{ ...row, ref }], { [target]: { ...owner, ref } });
    assert.equal(result.exitCode, 0);
  });
}
for (const ref of ["org/demo#7", "foo/bar#7"]) {
  void test("unassociated checkout claim " + ref, (t) => {
    const { row, deferred } = fixture(t);
    deferred([{ ...row, ref }], {});
    deferred([{ ...row, ref, repo: "other" }], {});
    deferred([{ ...row, ref, result: "findings" }], {});
  });
}

void test("an unassociated PR URL needs the full identity projection", (t) => {
  const { row, deferred } = fixture(t);
  deferred([{ ...row, ref: "https://github.com/org/demo/pull/7" }], {});
});

for (const host of ["github.com", "gitlab.com"]) {
  const endpoint = host + "/org/demo";
  const item = endpoint + "#7";
  void test("PR URL checkout advisory respects shared numbers on " + host, (t) => {
    const { row, compare } = fixture(t, "", undefined, endpoint);
    const ref = "https://" + endpoint + "/pull/7";
    const result = compare([{ ...row, ref }], { [item]: { ...owner, ref } });
    const shadow = host === "github.com" ? "same" : "unresolved";
    assert.ok(result.stdout.includes("current=distinct shadow=" + shadow));
  });
  void test("qualified .git owner cannot approve on " + host, (t) => {
    const { row, invoke, python, path, receipt } = fixture(t, "", undefined, endpoint);
    const ref = endpoint + ".git#7";
    const rows = [{ ...row, ref }];
    const actual = invoke(rows, { [item]: { ...owner, ref } });
    const { expected } = python(rows);
    assert.equal(expected.exitCode, 3, expected.stdout);
    assert.ok(expected.stdout.includes("record a full review"), expected.stdout);
    assert.equal(actual.status, "defer", JSON.stringify(actual));
    assert.ok(!fs.existsSync(receipt));
    assert.ok(!fs.existsSync(path + ".reviews.lock.sqlite"));
    assert.equal(fs.readFileSync(path, "utf8"), JSON.stringify(rows[0]) + "\n");
  });
}

for (const ref of [
  "PR-17",
  "#17",
  "github.com/org/other-repo#17",
  "github.com-org-other-repo#17",
  "other#17",
]) {
  void test("unrelated repository can reuse a PR number: " + ref, (t) => {
    const { compare, row } = fixture(t, "", undefined, "github.com/org/demo", "17");
    const other = { repo: "other-repo", ref, event: "complete", run_id: "elsewhere" };
    assert.equal(compare([other, { ...row, ref: "github.com/org/demo#17" }], {}).exitCode, 0);
  });
  void test("a foreign review cannot supply evidence: " + ref, (t) => {
    const { compare, row } = fixture(t, "", undefined, "github.com/org/demo", "17");
    const other = { ...row, repo: "other-repo", ref, base: "a".repeat(40), head: "b".repeat(40) };
    assert.equal(
      compare([other, { ...row, ref: "github.com/org/demo#17", run_id: "own" }], {}).exitCode,
      0,
    );
    assert.equal(compare([other], {}).exitCode, 3);
  });
}

for (const event of ["select", "implementation"]) {
  void test("foreign " + event + " only reports differences when read", (t) => {
    const { compare, row } = fixture(t);
    const foreign = { repo: "other", ref: "PR-7", event, run_id: "other" };
    assert.equal(compare([foreign, { ...row, ref: target }], {}).exitCode, 0);
    assert.equal(compare([foreign], {}).exitCode, 3);
  });
}

void test("aliases, legacy bindings and the same target still need identity checks", (t) => {
  const { row, deferred } = fixture(t);
  const canonical = { ...row, ref: target };
  const foreign = { ...row, repo: "other", ref: "PR-7", run_id: "alternate" };
  deferred([canonical, { ...foreign, repo: "old" }], {});
  deferred([canonical, { ...foreign, ref: target }], {});
  deferred([canonical, foreign], { [target]: { ...owner, ref: "PR-7" } });
});

void test("Python recovers mapped evidence and equivalent reordered replays before locking", (t) => {
  const fx = fixture(t);
  for (const rows of [
    ...[
      { resolves: null },
      { resolves: ["old"] },
      { evidence: [] },
      { evidence: undefined },
      { report: "bad report" },
      { candidate_sha256: fx.row.head },
    ].map((change) => [{ ...fx.row, ...change }]),
    [fx.row, Object.fromEntries(Object.entries(fx.row).reverse())],
  ]) {
    fx.deferred(rows);
    const { expected } = fx.python(rows);
    assert.equal(expected.exitCode, 0, expected.stdout);
    assert.ok(fs.existsSync(fx.receipt + ".py"));
  }
});
