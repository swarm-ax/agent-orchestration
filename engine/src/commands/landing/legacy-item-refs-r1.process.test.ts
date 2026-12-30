import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import { landingReviewEvidence } from "./entry-p6b.ts";
import { pyJsonLoads, type PyObject } from "./forge/py-json.ts";
import { fixture, target, label, map } from "./legacy-fixture.test.ts";
import { evidenceInput } from "./review-evidence-gate.test.ts";

for (const ref of ["#7", "PR-7", "github.com/ORG/demo#7"]) {
  for (const event of ["select", "review-round"]) {
    void test(`F1: ${event} on unmapped ${ref} still defers alongside canonical approval`, (t) => {
      const { row, invoke } = fixture(t);
      const alt =
        event === "select"
          ? { event, ref, repo: "demo", role: "implementer", run_id: row.run_id }
          : { ...row, ref, run_id: "other", result: "findings", finding_classes: { security: 1 } };
      const canonical = { ...row, ref: target };
      for (const rows of [
        [alt, canonical],
        [canonical, alt],
      ])
        assert.equal(invoke(rows, {}).status, "defer");
    });
  }
}
for (const change of [
  { cap_decision: "close-and-redesign" },
  { carb_decision: "redesign-required" },
  { result: "findings", cap_decision: "land" },
]) {
  void test("F2: defer legacy decision " + JSON.stringify(change), (t) => {
    const { row, deferred } = fixture(t);
    deferred(change.result !== undefined ? [{ ...row, ...change }] : [{ ...row, ...change }, row]);
  });
}
void test("F2: replay cannot change the same-family reviewer into another family", (t) => {
  const { row, invoke, receipt } = fixture(t);
  const author = {
    event: "implementation",
    repo: "demo",
    ref: label,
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
    effort: "high",
    implementer: "alpha-one",
    author_family: "alpha",
  };
  const result = invoke(
    [
      author,
      {
        ...review,
        model: "alpha-one",
        family: "alpha",
        provider: "prov-a",
        relation: "same-family",
      },
      {
        ...review,
        model: "beta-one",
        family: "beta",
        provider: "prov-b",
        relation: "cross-family",
      },
    ],
    map,
    "base",
    "high",
  );
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 3);
  assert.ok(result.stdout.includes("reconcile conflicting legacy review rounds"));
  assert.ok(!fs.existsSync(receipt));
});
void test("F3: overlay rejection is recorded as association-scope", (t) => {
  const { row, held, path } = fixture(t);
  held([row], map, "overlay");
  const gates = JSON.parse(fs.readFileSync(path + ".gates.json", "utf8")) as Record<
    string,
    { reason: string }
  >;
  assert.deepEqual(
    Object.values(gates).map((g) => g.reason),
    ["association-scope"],
  );
});
void test("F4: defer an empty canonical range before offering legacy recovery", (t) => {
  const { row, invoke } = fixture(t);
  const prior = { ...row, ref: target, run_id: "prior", head: row.base };
  assert.equal(invoke([prior, row], {}).status, "defer");
});
void test("F4: delegate recovery beside a disqualified canonical review", (t) => {
  const { row, deferred } = fixture(t);
  const prior = {
    ...row,
    ref: target,
    run_id: "prior",
    model: "unknown",
    implementer: "alpha-one",
  };
  deferred([prior, row], {});
});

void test("F4: uppercase arguments match lowercase review object IDs", () => {
  const base = "a".repeat(40),
    head = "b".repeat(40);
  const row = {
    event: "review-round",
    repo: "example",
    ref: "PR-42",
    run_id: "lower",
    base,
    head,
    result: "clean",
    evidence: ["ok"],
    dirty: false,
  };
  const input = evidenceInput([[1, pyJsonLoads(JSON.stringify(row)) as PyObject]], {
    a: { base: base.toUpperCase(), head: head.toUpperCase() },
  });
  const res = landingReviewEvidence(input);
  assert.ok(res.lines.includes("legacy review: lower repo=example ref=PR-42 head=" + head));
});
