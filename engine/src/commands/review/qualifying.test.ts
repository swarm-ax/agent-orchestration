import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadCatalog } from "../../reviewer-selection/entry.ts";
import { qualifyingReview, receiptAuthorModel, receiptModel } from "./entry.ts";
import type { Row } from "./entry.ts";
import { Defer } from "./report-text.ts";

const dir = mkdtempSync(join(tmpdir(), "qualifying-unit-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
mkdirSync(join(dir, "home"));
writeFileSync(
  join(dir, "catalog.yaml"),
  `models:
  - {id: alpha-one, family: alpha, aliases: [a1]}
  - {id: alpha-two, family: alpha}
  - {id: beta-one, family: beta}
  - {id: beta.two, family: beta}
  - {id: beta-two, family: beta}
`,
);
const catalog = loadCatalog(join(dir, "catalog.yaml"), join(dir, "home", "assets.yaml"));
const [A, B, C, D] = ["a", "b", "c", "d"].map((char) => char.repeat(40)) as [
  string,
  string,
  string,
  string,
];
const AUTHOR = { model: "alpha-one" };

/** A cross-family review of alpha-one's work on A..B that qualifies. */
const CROSS: Row = {
  model: "beta-one",
  family: "beta",
  provider: "lab",
  effort: "high",
  relation: "cross-family",
  author_family: "alpha",
  implementer: "alpha-one",
  dirty: false,
  run_id: "r1",
  evidence: ["clean"],
  base: A,
  head: B,
  result: "clean",
};
const SAME: Row = {
  ...CROSS,
  model: "alpha-two",
  family: "alpha",
  relation: "same-family",
  role: "reviewer",
};
const pick = (rows: Row[], options = {}, ready = rows) =>
  qualifyingReview(rows, ready, catalog, AUTHOR, "alpha", options);

void test("Q0, Q1: a cross-family review qualifies; an author the catalog lacks never does", () => {
  assert.equal(pick([CROSS]), CROSS);
  assert.equal(qualifyingReview([CROSS], [CROSS], catalog, { model: "gone" }, "alpha"), undefined);
  assert.equal(pick([CROSS], {}, []), undefined);
});

void test("Q2: each rule a row breaks leaves it unqualified", () => {
  const broken: Row[] = [
    { ...CROSS, unexecuted: [] },
    { ...CROSS, model: "unknown" },
    { ...CROSS, family: "alpha" },
    { ...CROSS, provider: "la b" },
    { ...CROSS, effort: 5 },
    { ...CROSS, model: "a1", family: "alpha", relation: "same-family", role: "reviewer" },
    { ...CROSS, relation: "same-family" },
    { ...CROSS, relation: "other" },
    { ...CROSS, author_family: "beta" },
    { ...CROSS, implementer: "a1" },
    { ...CROSS, dirty: null },
    { ...CROSS, run_id: "bad id" },
    { ...CROSS, evidence: "clean" },
    { ...CROSS, evidence: ["bad pointer"] },
    { ...CROSS, report: "nope" },
    { ...CROSS, evidence: [] },
    { ...CROSS, head: "xyz" },
    { ...CROSS, base: null, head: null },
    { ...CROSS, delta_from: B },
    { ...CROSS, delta_from: C },
  ];
  for (const row of broken) assert.equal(pick([row], { sameFamilyRange: [A, B] }), undefined);
  assert.equal(pick([{ ...CROSS, evidence: [], report: "https://r.io/1" }]) !== undefined, true);
  assert.equal(pick([{ ...CROSS, relation: null }]) !== undefined, true);
});

void test("Q3: a same-family review needs the allowed range, its role and the same-family relation", () => {
  assert.equal(pick([SAME]), undefined);
  assert.equal(pick([SAME], { sameFamilyRange: [A, B] }), SAME);
  assert.equal(pick([SAME], { sameFamilyRange: [A, C] }), undefined);
  assert.equal(pick([{ ...SAME, role: "implementer" }], { sameFamilyRange: [A, B] }), undefined);
  assert.equal(
    pick([{ ...SAME, relation: "cross-family" }], { sameFamilyRange: [A, B] }),
    undefined,
  );
  // Refused without the range, a same-family review covers no range for a later delta.
  const delta = { ...CROSS, delta_from: B, head: C, run_id: "r2" };
  assert.equal(pick([SAME, delta]), undefined);
  assert.equal(pick([SAME, delta], { sameFamilyRange: [A, B] }), delta);
});

void test("Q4: a delta needs its base range reviewed first, a verified fix, or a verified range diff", () => {
  const delta = { ...CROSS, base: A, delta_from: B, head: C };
  assert.equal(pick([delta]), undefined);
  assert.equal(pick([CROSS, delta]), delta);
  // A row with no known result qualifies itself but covers no range for a later delta.
  const weird = { ...CROSS, result: "weird" };
  assert.equal(pick([weird, delta]), weird);
  assert.equal(pick([weird, delta], {}, [delta]), undefined);
  assert.equal(pick([delta], { verifiedFixes: new Set([delta]) }), delta);
  const diff = { ...delta, scope: "range-diff" };
  assert.equal(pick([diff], { verifiedTransitions: true }), undefined, "the shape needs old_base");
  // A range diff with its old range: verified transitions take its delta as it is.
  const moved = { ...diff, old_base: D, old_head: B };
  assert.equal(pick([moved], { verifiedTransitions: true }), moved);
  assert.equal(pick([moved]), undefined);
  const merge = { ...CROSS, scope: "merge-resolution", model: "unknown" };
  assert.equal(pick([merge, delta], { verifiedTransitions: true }), delta);
  assert.equal(pick([merge, delta]), undefined);
  assert.equal(pick([CROSS, delta], {}, [CROSS]), CROSS, "only a ready row is selected");
});

void test("Q5: pointers and reports follow Python whitespace rules", () => {
  for (const part of ["é", "💡", "\ufeff", "\u0085", "\u3000", "\x1f"]) {
    const accepted = ["é", "💡", "\ufeff"].includes(part);
    for (const row of [
      { ...CROSS, evidence: ["https://x.io/" + part] },
      { ...CROSS, report: "https://r" + part + ".io/1" },
    ])
      assert.equal(pick([row]), accepted ? row : undefined);
  }
});

void test("Q5: an unhashable range still defers", () => {
  const merge = { ...CROSS, scope: "merge-resolution", base: [A] };
  assert.throws(() => pick([merge], { verifiedTransitions: true }), Defer);
  // A row a rule before the pointers already refuses never reaches them, as in Python.
  const dirty = { ...CROSS, dirty: null, evidence: ["https://x.io/\u00e9"] };
  assert.equal(pick([dirty]), undefined);
});

void test("receipt models: the row's family, pool and effort; an author's spelling two ids share", () => {
  assert.equal(receiptModel(catalog, CROSS)?.get("id"), "beta-one");
  assert.equal(receiptModel(catalog, { ...CROSS, provider: "a:b" }), undefined);
  assert.equal(receiptModel(catalog, { ...CROSS, effort: "turbo" }), undefined);
  const implemented = { ...CROSS, event: "implementation", model: "a1", family: "alpha" };
  assert.equal(receiptModel(catalog, implemented)?.get("id"), "alpha-one");
  // beta.two and beta-two normalize alike: only the exact other spelling resolves.
  assert.equal(receiptAuthorModel(catalog, "beta_two"), undefined);
  assert.equal(receiptAuthorModel(catalog, "beta-two"), undefined);
  assert.equal(receiptAuthorModel(catalog, "beta.two")?.get("id"), "beta.two");
  assert.equal(receiptAuthorModel(catalog, "a1")?.get("id"), "alpha-one");
  assert.equal(receiptAuthorModel(catalog, 5), undefined);
});
