import assert from "node:assert/strict";
import test from "node:test";

import { reportEntries } from "./report-entries.ts";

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
