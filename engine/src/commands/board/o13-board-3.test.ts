import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { formatAlertLines, readAlerts } from "./board-alerts.ts";
import { knownAnswer } from "./board-decisions.ts";
import type { Plan, Row } from "./board-plans.ts";
import { appendSignal, signal } from "./friction-signal.ts";
import { DAY_MICROS, stampMicros } from "./issue-flow-summary.ts";

function makeRow(overrides: Partial<Row>): Row {
  return {
    id: "p1",
    item: "Item",
    state: "running",
    ref: "#12",
    decision: "ship it?",
    after: [],
    updated: "",
    needs: false,
    problem: "",
    group: "active",
    readiness: "ready",
    blockers: [],
    threads: ["t-1"],
    decisions: "",
    asked: "",
    rejected: "",
    decisionsCol: true,
    askedCol: false,
    harnesses: { "t-1": "codex" },
    ...overrides,
  };
}

function makePlan(rows: Row[]): Plan {
  return {
    slug: "p",
    span: true,
    closed: false,
    rows,
    owner: "owner-1",
    repo: null,
    hasRepo: false,
    reportsTo: null,
    holds: [],
    held: new Set(),
    paused: false,
    mtime: 0,
  };
}

void test("knownAnswer hashes non-flat decision entries without deferring", () => {
  const decision = {
    at: "2026-03-04T00:00:00Z",
    text: "yes",
    question: "ship it?",
    "10": "ten",
    "2": "two",
    "0": "zero",
    meta: { nested: [1, true, null] },
  };
  const row = makeRow({
    needs: true,
    group: "needs-owner",
    decisions: JSON.stringify([decision]),
  });
  const result = knownAnswer(row, []);
  assert.equal(result.answer?.text, "yes");
  assert.equal(result.answer.key.length, 64);
  assert.equal(
    Array.from(result.answer.key).every((ch) => "0123456789abcdef".includes(ch)),
    true,
  );
});

void test("stampMicros parses hour 24:00:00 as next day and rejects 24:01:00", () => {
  const midnight = stampMicros("2026-03-05T00:00:00Z");
  const start = stampMicros("2026-03-04T00:00:00+00:00");
  assert.notEqual(start, undefined);
  assert.equal(stampMicros("2026-03-04T24:00:00Z"), midnight);
  assert.equal(stampMicros("2026-03-04T24:00:00.000Z"), midnight);
  assert.equal(stampMicros("2026-03-04T24:00:00+00:00"), (start ?? 0) + DAY_MICROS);
  assert.equal(stampMicros("2026-03-04T24:01:00Z"), undefined);
});

void test("appendSignal writes a JSONL row and reports unreadable target note", () => {
  const box = mkdtempSync(join(tmpdir(), "friction-signal-"));
  try {
    const ledger = join(box, "ledger.jsonl");
    const row = signal(
      "review-round",
      ["rejection", "review-round", "dirty-range"],
      "2026-03-04T00:00:00Z",
      {
        component: "orch",
        repo: "owner/repo",
        ref: "#12",
        runId: "run-1",
      },
    );
    assert.equal(appendSignal(ledger, row, { durable: false }), undefined);
    const saved = JSON.parse(readFileSync(ledger, "utf8").trim()) as Record<string, string>;
    assert.equal(saved.event, "friction");
    assert.equal(saved.signature, "rejection:review-round:dirty-range");
    assert.equal(saved.run_id, "run-1");

    const dirAsFile = join(box, "dir-ledger");
    mkdirSync(dirAsFile);
    const note = appendSignal(dirAsFile, row, { durable: false });
    assert.equal(
      note?.startsWith("note: could not record friction signal; restore write access to "),
      true,
    );
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

void test("readAlerts filters active items, normalizes Z, and reports corrupt state", () => {
  const box = mkdtempSync(join(tmpdir(), "board-alerts-"));
  try {
    const plan = makePlan([makeRow({})]);
    writeFileSync(
      join(box, ".conversations.tick.json"),
      JSON.stringify({
        observed_at: "2026-03-04T04:06:07Z",
        alerts: [
          { plan: "p", item: "p1", thread: "t-1", harness: "codex", classification: "stalled" },
          { plan: "p", item: "p1", thread: "t-1", harness: "claude", classification: "stalled" },
        ],
      }),
    );
    const ok = readAlerts(box, [plan], undefined);
    assert.equal(ok.note, undefined);
    assert.equal(ok.alerts.length, 1);
    assert.equal(ok.alerts[0]?.observed_at, "2026-03-04T04:06:07+00:00");
    assert.deepEqual(
      formatAlertLines(ok.alerts, Date.parse("2026-03-04T05:06:07Z") / 1000, false),
      ["conversation: p/p1 | stalled | observed 60m ago | recipient owner-1"],
    );
    assert.deepEqual(formatAlertLines(ok.alerts, Date.parse("2026-03-04T05:06:07Z") / 1000, true), [
      "conversation: p/p1 | stalled | observed 60m ago | recipient owner-1",
      "  Worker ID: t-1",
    ]);

    writeFileSync(
      join(box, ".conversations.tick.json"),
      JSON.stringify({
        observed_at: "2026-03-04T04:06:07Z",
        alerts: [{ plan: "p", item: "p1", thread: "t-1", classification: "bogus" }],
      }),
    );
    const bad = readAlerts(box, [plan], undefined);
    assert.deepEqual(bad, {
      alerts: [],
      note: "conversation state unreadable; restore it and rerun tick --snapshot",
    });
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});
