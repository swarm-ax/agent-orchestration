import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import { fixture, target, label, map } from "./legacy-fixture.test.ts";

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
  void test("F2: reject legacy decision " + JSON.stringify(change), (t) => {
    const { row, held } = fixture(t);
    held(change.result ? [{ ...row, ...change }] : [{ ...row, ...change }, row]);
  });
}
void test("F2: replay cannot change the same-family reviewer into another family", (t) => {
  const { row, held } = fixture(t);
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
  held(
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
for (const variant of ["older", "disqualified"]) {
  void test("F4: offer recovery beside a canonical review that is " + variant, (t) => {
    const { row, held } = fixture(t);
    const extra =
      variant === "older" ? { head: row.base } : { model: "unknown", implementer: "alpha-one" };
    const out = held([{ ...row, ref: target, run_id: "prior", ...extra }, row], {});
    assert.ok(out.includes("legacy review: rev"), out);
  });
}
