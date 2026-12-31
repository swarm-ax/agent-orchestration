import assert from "node:assert/strict";
import { test } from "node:test";

import { decideNotice } from "./notice-decision.ts";

// Every route is advice only. Holds preserve pending, suppress requires exact
// proof, drop requires obsolescence or a gone target. No route reads external
// state, takes a lock, waits, sends or acknowledges anything.
type Input = Parameters<typeof decideNotice>[0];
const fact = Object.freeze({
  host: "github.com",
  repo: "org/repo",
  pr: 8,
  head: "a".repeat(40),
  thread: "target",
  visit: "enqueue-1",
  outcome: "dequeued",
} as const);
const base: Input = Object.freeze({
  enabled: true,
  fact,
  detectedAt: 1000,
  now: 46000,
  forge: "current",
  target: "clear",
  listener: "none",
  proof: null,
});
const decide = (patch: Partial<Input>) => decideNotice({ ...base, ...patch });

void test("disabled, invalid clock, batching and fresh forge evidence", () => {
  assert.equal(decide({ enabled: false }).reason, "disabled");
  for (const now of [NaN, Infinity, 999]) assert.equal(decide({ now }).reason, "clock");
  assert.equal(decide({ detectedAt: NaN }).reason, "clock");
  assert.equal(decide({ now: 10999 }).reason, "batch");
  assert.equal(decide({ now: 11000 }).action, "send");
  assert.deepEqual(decide({ forge: "unknown" }), { action: "hold", reason: "forge" });
  assert.equal(decide({ fact: null }).reason, "identity");
  assert.equal(decide({ fact: { ...fact, outcome: "unavailable" } }).action, "send");
});

void test("only fresh obsolescence overrides a held question", () => {
  for (const forge of ["merged", "requeued"] as const)
    assert.equal(decide({ forge, target: "question" }).action, "drop");
  const closed = { ...fact, outcome: "closed" } as const;
  assert.equal(decide({ fact: closed, forge: "reopened" }).action, "drop");
  assert.equal(decide({ forge: "reopened" }).action, "send");
  const changed = { ...fact, outcome: "head-changed" } as const;
  assert.equal(decide({ fact: changed, forge: "head-changed" }).action, "send");
});

void test("B1 a push without requeue preserves an outstanding departure", () => {
  const forge = "head-changed";
  assert.deepEqual(decide({ forge, target: "question" }), { action: "hold", reason: "question" });
  assert.equal(decide({ forge, target: "clear" }).action, "send");
});

void test("B2 a sustained 404 without a known head is deliverable and null is no wildcard", () => {
  const missing = { ...fact, outcome: "unavailable", head: null } as const;
  const proof = { kind: "recorded", fact: missing } as const;
  assert.equal(decide({ fact: missing }).action, "send");
  assert.equal(decide({ fact: missing, proof }).action, "suppress");
  assert.equal(decide({ fact: { ...missing, head: fact.head }, proof }).action, "send");
});

void test("F2 incomplete identity cannot send or match a receipt", () => {
  for (const key of ["host", "repo", "thread", "visit"] as const) {
    for (const value of ["", "  "]) {
      const incomplete = { ...fact, [key]: value };
      const proof = { kind: "recorded", fact: incomplete } as const;
      assert.deepEqual(decide({ fact: incomplete, proof }), { action: "hold", reason: "identity" });
    }
  }
});

void test("missing target differs from gone, unsafe questions hold beyond the margin", () => {
  assert.equal(decide({ target: "gone" }).action, "drop");
  for (const target of ["target-missing", "question", "snapshot-unreadable", "schema"] as const)
    assert.deepEqual(decide({ target, now: 999999 }), { action: "hold", reason: target });
});

void test("D1 cancelled or unrelated turn, wait exit and watch prefix are never proof", () => {
  // An adapter can report possible activity but cannot infer a receipt from timing.
  for (const listener of ["possible", "unknown"] as const) {
    assert.equal(decide({ listener, now: 45999 }).action, "hold");
    assert.equal(decide({ listener }).action, "send");
  }
});

void test("D2 a confirmed close wake survives watch end, endedWatch alone is uncertain", () => {
  const closed = { ...fact, outcome: "closed" } as const;
  const input = { fact: closed, listener: "unknown" } as const;
  assert.equal(decide(input).action, "send");
  assert.equal(decide({ ...input, proof: { kind: "delivered", fact: closed } }).action, "suppress");
});

void test("a recorded fact never covers a sibling PR or a new visit on the same head", () => {
  const proof = { kind: "recorded", fact } as const;
  assert.equal(decide({}).action, "send");
  assert.equal(decide({ proof }).action, "suppress");
  for (const other of [
    { visit: "enqueue-2" },
    { pr: 9 },
    { thread: "other" },
    { repo: "another/repo" },
    { host: "another.host" },
    { head: "b".repeat(40) },
    { outcome: "closed" },
  ] as const) {
    const next = { ...fact, ...other };
    assert.equal(decide({ fact: next, proof }).action, "send");
    assert.equal(decide({ proof: { kind: "delivered", fact: next } }).action, "send");
  }
});
