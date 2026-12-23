// The appended review row and its line: `_append_review`, `inherited_ref` and `_encode_event`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { appendedReview, reviewLine } from "./entry.ts";
import type { Row } from "./entry.ts";
import { Defer } from "./report-text.ts";

const SEAL = { host: "host-1", key: "1".repeat(32), version: "1.2.3" };
const NOW = "2026-01-01T12:30:45";

void test("the line is Python's compact ASCII JSON with the store's keys last or in place", () => {
  const row = { a: 'é😀\u2028\u007f\u0001"\\\n', b: [1, true, null], c: { d: -3 } };
  // json.dumps(row, separators=(",", ":")) in Python 3.
  const python = String.raw`{"a":"\u00e9\ud83d\ude00\u2028\u007f\u0001\"\\\n","b":[1,true,null],"c":{"d":-3}`;
  const tail = `"host_id":"host-1","idempotency_key":"${"1".repeat(32)}","skill_version":"1.2.3"}\n`;
  assert.equal(reviewLine(row, SEAL), `${python},${tail}`);
  const kept = reviewLine({ skill_version: "0.0.1", host_id: "old", x: 1 }, SEAL);
  assert.equal(
    kept,
    `{"skill_version":"1.2.3","host_id":"host-1","x":1,"idempotency_key":"${"1".repeat(32)}"}\n`,
  );
  const own = JSON.parse('{"__proto__":1}') as Row;
  assert.ok(reviewLine(own, SEAL).startsWith('{"__proto__":1,'));
});

void test("a value JS would write unlike Python defers", () => {
  const values = [1.5, -0, 2 ** 53, Number.NaN, undefined, Object.create(null), new Map(), 1n];
  for (const [index, value] of values.entries())
    assert.throws(() => reviewLine({ value }, SEAL), Defer, `value ${index}`);
  assert.throws(() => reviewLine({ classes: { 0: 1 } }, SEAL), Defer);
  assert.throws(() => reviewLine({ nested: [{ deep: 0.5 }] }, SEAL), Defer);
  assert.throws(() => reviewLine({}, { ...SEAL, version: "1.2" }), Defer);
});

void test("a first round gets exact_run and ts; the store keys and dispositions stay off the row", () => {
  const effective = {
    run_id: "r1",
    idempotency_key: "k",
    _adjudications: [],
    resolves_added: ["x"],
  };
  const { effective: next, row } = appendedReview(effective, {}, [], NOW);
  assert.deepEqual(next, {
    run_id: "r1",
    idempotency_key: "k",
    _adjudications: [],
    exact_run: true,
    ts: NOW,
  });
  assert.deepEqual(row, { run_id: "r1", exact_run: true, ts: NOW });
  assert.deepEqual(effective.resolves_added, ["x"]);
});

void test("a repeated turn inherits its first row's identity and timestamp", () => {
  const kept = { ref: "main", ref_identity: { kind: "kept" }, ts: "2025-01-01T00:00:00" };
  const { row } = appendedReview({ ...kept, exact_run: false }, kept, ["r2"], NOW);
  assert.deepEqual(row, {
    ref: "main",
    ref_identity: { kind: "kept" },
    ts: "2025-01-01T00:00:00",
    exact_run: true,
    resolves_added: ["r2"],
    resolves_amended_at: NOW,
  });
  const local = appendedReview({ ref: "main" }, { ref: "main", repo: "x" }, [], NOW).row;
  assert.deepEqual(local.ref_identity, {
    version: 1,
    kind: "local",
    namespace: "x",
    local_id: "main",
  });
  const unverified = {
    version: 1,
    kind: "unverified",
    item_kind: "unknown",
    item_id: "",
    claim: "",
  };
  assert.deepEqual(appendedReview({ a: 1 }, { ref: "" }, [], NOW).row.ref_identity, unverified);
  assert.deepEqual(appendedReview({ a: 1 }, { ref: 7 }, [], NOW).row.ref_identity, unverified);
  // `_claim` reads PR numbers, URLs and `owner/repo#N`; a 64-character ref is a digest.
  for (const ref of ["PR-12", "12", "https://github.com/o/r/pull/1", "o/r#1", "a".repeat(64)])
    assert.throws(() => appendedReview({ a: 1 }, { ref, repo: "x" }, [], NOW), Defer, ref);
});
