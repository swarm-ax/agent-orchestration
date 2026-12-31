import assert from "node:assert/strict";
import test from "node:test";

import { reportEntry } from "./report-entries.ts";

function reportEntries(
  rows: readonly (readonly [number, Record<string, unknown>])[],
  options: Parameters<typeof reportEntry>[2],
): (readonly [number, Record<string, unknown>])[] {
  const kept: (readonly [number, Record<string, unknown>])[] = [];
  for (const [pos, row] of rows) {
    const entry = reportEntry(pos, row, options);
    if (entry !== null) kept.push(entry);
  }
  return kept;
}

function evidence(event: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { event, repo: "app", ts: "2026-12-01T00:00:00Z", ...extra };
}

void test("retro snapshot keeps audit and scoring fields with original positions", () => {
  const rows: (readonly [number, Record<string, unknown>])[] = [
    [0, evidence("usage", { details: "large payload" })],
    [
      1,
      evidence("complete", {
        ref: "PR-12",
        select_missing: true,
        outcome: "failed",
        issue: "#7",
        failure_class: "scope",
        details: "large payload",
      }),
    ],
    [2, evidence("report", { ref: "irrelevant", details: "large payload" })],
    [
      3,
      evidence("friction", {
        ref: "PR-12",
        note: "friction details",
        error_excerpt: "the error",
        issue: "#7",
      }),
    ],
  ];
  const entries = [...reportEntries(rows, { full: true })];
  assert.deepEqual(
    entries.map(([pos]) => pos),
    [1, 2, 3],
  );
  const expectedComplete = { ...rows[1]?.[1] };
  delete expectedComplete.details;
  assert.deepEqual(entries[0]?.[1], expectedComplete);
  assert.deepEqual(entries[1]?.[1], evidence("report"));
  assert.equal(entries[2]?.[1].note, "friction details");
  assert.equal(entries[2][1].error_excerpt, "the error");
});

void test("retro snapshot with full false omits friction note and error_excerpt", () => {
  const rows: (readonly [number, Record<string, unknown>])[] = [
    [
      4,
      evidence("friction", {
        ref: "PR-12",
        issue: "#7",
        category: "navigation",
        component: "cli",
        unlinked: false,
        note: "friction details",
        error_excerpt: "the error",
        details: "large payload",
      }),
    ],
  ];
  const entries = [...reportEntries(rows, { full: false })];
  assert.deepEqual(entries, [
    [
      4,
      evidence("friction", {
        ref: "PR-12",
        issue: "#7",
        category: "navigation",
        component: "cli",
        unlinked: false,
      }),
    ],
  ]);
});

void test("retro snapshot keeps gate rows and drops other repo-optional events", () => {
  const skipped = [
    "usage",
    "quota-sample",
    "runtime-evidence",
    "capacity",
    "identity-correction",
    "stalled-tick",
    "board-nudge",
  ];
  const rows: (readonly [number, Record<string, unknown>])[] = [
    ...skipped.map((event, idx) => [idx, evidence(event, { details: "skip me" })] as const),
    [
      skipped.length,
      evidence("gate", {
        ref: "PR-90",
        gate: "land-check",
        reason: "review-chain",
        component: "review",
        details: "large payload",
      }),
    ],
  ];
  const entries = [...reportEntries(rows, { full: true })];
  assert.deepEqual(
    entries.map(([pos]) => pos),
    [skipped.length],
  );
  assert.deepEqual(
    entries[0]?.[1],
    evidence("gate", {
      ref: "PR-90",
      gate: "land-check",
      reason: "review-chain",
      component: "review",
    }),
  );
});

void test("retro snapshot routes select and signed friction rows to sink with cluster keys", () => {
  const sink: Record<string, unknown>[] = [];
  const rows: (readonly [number, Record<string, unknown>])[] = [
    [
      10,
      evidence("select", {
        ref: "PR-1",
        role: "reviewer",
        run_id: "r1",
        signature: "sig-select",
        idempotency_key: "k1",
        skill_version: "v1",
        details: "ignored",
      }),
    ],
    [
      11,
      evidence("friction", {
        ref: "PR-2",
        signature: "sig-friction",
        run_id: "r2",
        idempotency_key: "k2",
        skill_version: "v2",
        note: "dropped",
        error_excerpt: "dropped",
      }),
    ],
    [12, evidence("friction", { ref: "PR-3", note: "kept without signature" })],
  ];
  const entries = [...reportEntries(rows, { full: true, sink })];
  assert.deepEqual(
    entries.map(([pos]) => pos),
    [10, 12],
  );
  assert.deepEqual(entries[0]?.[1], evidence("select", { ref: "PR-1", role: "reviewer" }));
  assert.deepEqual(
    entries[1]?.[1],
    evidence("friction", { ref: "PR-3", note: "kept without signature" }),
  );
  assert.deepEqual(sink, [
    {
      event: "select",
      signature: "sig-select",
      repo: "app",
      ref: "PR-1",
      run_id: "r1",
      ts: "2026-12-01T00:00:00Z",
      idempotency_key: "k1",
      skill_version: "v1",
    },
    {
      event: "friction",
      signature: "sig-friction",
      repo: "app",
      ref: "PR-2",
      run_id: "r2",
      ts: "2026-12-01T00:00:00Z",
      idempotency_key: "k2",
      skill_version: "v2",
    },
  ]);
});

void test("retro snapshot keeps only common fields for non-string events", () => {
  const rows: (readonly [number, Record<string, unknown>])[] = [
    [20, { event: 123, repo: "app", ts: "2026-12-01T00:00:00Z", ref: "PR-5", details: "x" }],
    [21, { event: null, repo: "app", ts: "2026-12-01T00:00:00Z", ref: "PR-6", details: "y" }],
  ];
  const entries = [...reportEntries(rows, { full: true })];
  assert.deepEqual(entries, [
    [20, { event: 123, repo: "app", ts: "2026-12-01T00:00:00Z" }],
    [21, { event: null, repo: "app", ts: "2026-12-01T00:00:00Z" }],
  ]);
});
