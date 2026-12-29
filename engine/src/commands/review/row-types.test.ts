// The canonical-type gate in front of the ported round rules (cases.md, the HARD REQUIREMENT for
// B4f): B4B1-B4B3 from the B4b r1 review, and the int/float split that `JSON.parse` loses.
import assert from "node:assert/strict";
import { test } from "node:test";

import { pyJsonLoads, PyFloat } from "../landing/forge/py-json.ts";
import type { PyObject } from "../landing/forge/py-json.ts";
import { pyTruthy } from "../landing/forge/py-value.ts";
import { truthy } from "./projection.ts";
import { Defer } from "./report-text.ts";
import { checkReviewRow, reviewRow } from "./row-types.ts";

const SHA = "a".repeat(40);
const row = (text: string) => reviewRow(pyJsonLoads(text) as PyObject);
const defers = (text: string) => assert.throws(() => row(text), Defer, text);
const base = `"event":"review-round","repo":"o/r","ref":"PR-7","run_id":"r1"`;
const with_ = (fields: string) => `{${base},${fields}}`;

void test("B4B1: string counts defer, with and without delta_from", () => {
  defers(with_(`"finding_classes":{"other":"1","follow-up":"2"},"delta_from":"${SHA}"`));
  defers(with_(`"finding_classes":{"other":"1"}`));
  assert.deepEqual(row(with_(`"finding_classes":{"other":1,"follow-up":2}`)).finding_classes, {
    other: 1,
    "follow-up": 2,
  });
});

void test("B4B2: a bool _cap_round defers (true and false); an int passes", () => {
  defers(with_(`"_cap_round":true`));
  defers(with_(`"_cap_round":false`));
  assert.equal(row(with_(`"_cap_round":2`))._cap_round, 2);
});

void test("B4B3: cap_decision NaN, Infinity and -Infinity defer", () => {
  for (const value of ["NaN", "Infinity", "-Infinity"]) defers(with_(`"cap_decision":${value}`));
  assert.equal(row(with_(`"cap_decision":"ask"`)).cap_decision, "ask");
});

void test("integers are JSON ints: 1.0, 1e0, 1E0 and a bool defer where Python tests int", () => {
  for (const key of ["charge_v1", "lineage_depth", "_cap_round", "max_rounds"]) {
    for (const value of ["1.0", "1e0", "1E0", "true", '"1"']) defers(with_(`"${key}":${value}`));
    assert.equal(row(with_(`"${key}":1`))[key], 1);
  }
  defers(with_(`"finding_classes":{"blocking":1.0}`));
  defers(with_(`"finding_classes":{"blocking":true}`));
  defers(with_(`"finding_classes":[1]`));
});

void test("a float anywhere defers, since JS would write it back as an int", () => {
  defers(with_(`"note":2.0`));
  defers(with_(`"extra":{"deep":[1,{"x":0.5}]}`));
  defers(with_(`"extra":-0.0`));
});

void test("strings, bools and lists keep their types; null passes and stays apart from absent", () => {
  const STRINGS =
    "ref repo result cap_decision carb_decision scope role run_id patch_id budget_key preserved_from " +
    "base head old_base old_head delta_from candidate_manifest_sha256 event decision worker_run " +
    "provider model effort";
  for (const key of STRINGS.split(" ")) {
    defers(`{"event":"review-round","${key}":5}`);
    defers(`{"event":"review-round","${key}":["x"]}`);
  }
  for (const key of ["dirty", "hygiene_delta", "_implementer_run"]) {
    defers(with_(`"${key}":0`));
    defers(with_(`"${key}":"false"`));
    assert.equal(row(with_(`"${key}":false`))[key], false);
  }
  const parsed = row(with_(`"delta_from":null,"finding_classes":null,"dirty":null`));
  assert.equal(parsed.delta_from, null);
  assert.equal(parsed.finding_classes, null);
  assert.ok(Object.hasOwn(parsed, "dirty"));
  assert.ok(!Object.hasOwn(row(with_(`"dirty":false`)), "lineage_depth"));
});

void test("list fields have the documented item shape", () => {
  defers(with_(`"resolves":"r0"`));
  defers(with_(`"resolves":["r0",1]`));
  defers(with_(`"unexecuted":[null]`));
  defers(with_(`"items":[{"finding_id":"F1","original_class":"other"}]`));
  defers(with_(`"items":[{"finding_id":"F1","original_class":"other","original_reach":1}]`));
  defers(with_(`"items":["F1"]`));
  defers(with_(`"_adjudications":[{"finding_id":"F1"}]`));
  const item = `{"finding_id":"F1","original_class":"other","original_reach":"real","note":"n"}`;
  assert.deepEqual(row(with_(`"items":[${item}],"resolves":["r0"],"unexecuted":["tests"]`)).items, [
    { finding_id: "F1", original_class: "other", original_reach: "real", note: "n" },
  ]);
});

void test("keys keep Python's order; an integer-like key defers; __proto__ stays data", () => {
  const parsed = row(`{"zeta":1,${base},"alpha":2}`);
  assert.deepEqual(Object.keys(parsed), ["zeta", "event", "repo", "ref", "run_id", "alpha"]);
  defers(with_(`"0":1`));
  defers(with_(`"extra":{"10":1}`));
  assert.deepEqual(
    Object.keys(row(with_(`"extra":{"01":1,"4294967295":2,"-1":3}`)).extra as object),
    ["01", "4294967295", "-1"],
  );
  const proto = row(with_(`"__proto__":{"polluted":true}`));
  assert.ok(Object.hasOwn(proto, "__proto__"));
  assert.equal(Object.getPrototypeOf(proto), Object.prototype);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

void test("decoded floats use Python truthiness", () => {
  for (const [value, expected] of [
    [0, false],
    [-0, false],
    [1.5, true],
  ] as const) {
    const decoded = new PyFloat(value);
    assert.equal(pyTruthy(decoded), expected);
    assert.equal(truthy(decoded), expected);
  }
});

void test("read-only decoding keeps Python floats through nested extras", () => {
  const text = with_(`"extra":{"scores":[1.0,1e-05,-0.0,0.0]}`);
  const decoded = reviewRow(pyJsonLoads(text) as PyObject, { allowFloat: true });
  const scores = (decoded.extra as { scores: unknown[] }).scores;
  assert.ok(scores.every((value) => value instanceof PyFloat));
  assert.deepEqual(scores.map(String), ["1.0", "1e-05", "-0.0", "0.0"]);
  assert.throws(() => row(text), { message: "a review row holds a float" });
});

void test("preflight and read-only decoding check the same nested keys without losing floats", () => {
  const valid = pyJsonLoads(with_(`"extra":[{"01":2.0}]`)) as PyObject;
  checkReviewRow(valid);
  assert.ok(Array.isArray(reviewRow(valid, { allowFloat: true }).extra));
  const invalid = pyJsonLoads(with_(`"extra":[{"x":2.0,"1":3}]`)) as PyObject;
  assert.throws(() => checkReviewRow(invalid), Defer);
  assert.throws(() => reviewRow(invalid, { allowFloat: true }), Defer);
});
