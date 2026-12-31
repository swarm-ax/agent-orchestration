import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import { parseYaml } from "../../core/yaml.ts";
import { fixture, label, map, owner, target } from "./legacy-fixture.test.ts";
import { validatedOwners } from "./legacy-owners.ts";

const blocking = (row: Record<string, unknown>, extra: Record<string, unknown>) => ({
  ...row,
  run_id: "blk",
  result: "findings",
  finding_classes: { security: 1 },
  ...extra,
});

for (const legacyRef of [label, "#7", "my-task"]) {
  const refs = { [target]: { ...owner, ref: legacyRef } };

  void test(`F1: missing repo on mapped ${legacyRef} defers alongside canonical approval`, (t) => {
    const { row, invoke } = fixture(t);
    const canonical = { ...row, ref: target, run_id: "ok" };
    for (const repo of [undefined, null]) {
      const bad = blocking(row, { ref: legacyRef, repo });
      for (const rows of [
        [bad, canonical],
        [canonical, bad],
      ])
        assert.equal(invoke(rows, refs).status, "defer");
    }
  });

  void test(`F1: historical repo in names on mapped ${legacyRef} defers alongside canonical approval`, (t) => {
    const { row, invoke } = fixture(t, "", "old-name");
    const canonical = { ...row, ref: target, run_id: "ok" };
    const bad = blocking(row, { ref: legacyRef, repo: "old-name" });
    for (const rows of [
      [bad, canonical],
      [canonical, bad],
    ])
      assert.equal(invoke(rows, refs).status, "defer");
  });

  void test(`F1: other repo with fixedRepo on mapped ${legacyRef} defers alongside canonical approval`, (t) => {
    const { row, invoke } = fixture(t);
    const canonical = { ...row, ref: target, run_id: "ok" };
    const bad = blocking(row, { ref: legacyRef, repo: "other" });
    for (const rows of [
      [bad, canonical],
      [canonical, bad],
    ])
      assert.equal(invoke(rows, refs).status, "defer");
  });

  void test(`F1: event scope on mapped ${legacyRef} defers instead of being skipped`, (t) => {
    const { row, invoke } = fixture(t);
    const scope = { event: "scope", repo: "demo", ref: legacyRef, base: row.base, head: row.head };
    assert.equal(invoke([scope, { ...row, ref: legacyRef }], refs).status, "defer");
    assert.equal(invoke([scope, { ...row, ref: target }], refs).status, "defer");
  });
}

void test("F1 counterexample: H4 empty-rows case defers for another-repo legacy row alone", (t) => {
  const { row, deferred } = fixture(t);
  deferred([{ ...row, repo: "other" }], map);
});

void test("F2: local non-receipt mode does not hold association-scope on harness overlay, receipt mode still does", (t) => {
  const { row, invokeLocal, held, path } = fixture(t);
  const overlay =
    "harnesses:\n  other:\n    preferences:\n      review:\n        legacy_item_refs: {}\n";
  const localRow = { ...row, ref: "my-task" };
  const localRes = invokeLocal([localRow], overlay, "my-task");
  assert.equal(localRes.status, "defer");

  const receiptOut = held([row], {}, "overlay");
  assert.ok(
    receiptOut.includes("put preferences.review.legacy_item_refs in base assets.yaml"),
    receiptOut,
  );
  const gates = JSON.parse(fs.readFileSync(path + ".gates.json", "utf8")) as Record<
    string,
    { reason: string }
  >;
  assert.deepEqual(
    Object.values(gates).map((g) => g.reason),
    ["association-scope"],
  );
});

void test("validatedOwners defers duplicate folded hostless paths only when GitHub is involved", () => {
  const nonGh = parseYaml(`preferences:
  review:
    legacy_item_refs:
      "gitlab.com/org/demo#7": {repo: demo, ref: org/demo#7}
      "codeberg.org/Org/Demo#7": {repo: demo, ref: Org/Demo#7}
`);
  assert.ok(nonGh instanceof Map);
  assert.equal(validatedOwners(nonGh).length, 2);

  const withGh = parseYaml(`preferences:
  review:
    legacy_item_refs:
      "gitlab.com/Org/Demo#7": {repo: demo, ref: Org/Demo#7}
      "github.com/org/demo#7": {repo: demo, ref: org/demo#7}
`);
  assert.ok(withGh instanceof Map);
  assert.throws(() => validatedOwners(withGh), { message: "duplicate legacy path" });
});
