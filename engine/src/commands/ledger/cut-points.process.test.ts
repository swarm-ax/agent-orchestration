import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  assertLinearizable,
  assertLiveness,
  makeCutPointTempDir,
  mutateLedgerFirstCreate,
  mutateLedgerRotate,
  runCutPointMatrix,
  runPersistentMutation,
  type CutPointOutcome,
} from "../../../tooling/concurrency/cut-points.ts";
import { requireNoFastRuns } from "../board/tick-runs.ts";
import { ledgerLines } from "./reader.ts";

const FIRST_ROW = '{"event":"note","id":"first"}\n';
const ARCHIVE_ROW = '{"event":"note","id":"arch-1"}\n';
const ACTIVE_ROW = '{"event":"note","id":"act-2"}\n';
const FAST_USAGE_ROW = JSON.stringify({
  event: "usage",
  ts: "2026-03-04T04:00:00Z",
  source: "codex",
  provider: "codex",
  tier_thread: "t-1",
  service_tier: "fast",
});

function emptyLedgerSandbox() {
  const box = makeCutPointTempDir("ao-cut-ledger-empty-");
  const ledger = join(box.root, "ledger.jsonl");
  return { root: box.root, state: ledger, cleanup: box.cleanup };
}

function existingLedgerSandbox() {
  const box = makeCutPointTempDir("ao-cut-ledger-live-");
  const ledger = join(box.root, "ledger.jsonl");
  writeFileSync(ledger, FIRST_ROW, "utf8");
  return { root: box.root, state: ledger, cleanup: box.cleanup };
}

function tickSandbox() {
  const box = makeCutPointTempDir("ao-cut-tick-runs-");
  const aoDir = join(box.root, "ao");
  mkdirSync(aoDir, { recursive: true });
  const ledger = join(aoDir, "ledger.jsonl");
  const cache = join(box.root, "cache");
  return {
    root: box.root,
    state: { ledger, env: { HOME: box.root, XDG_CACHE_HOME: cache, PATH: process.env.PATH ?? "" } },
    cleanup: box.cleanup,
  };
}

function readTexts(path: string, stable: boolean): string[] {
  return [...ledgerLines(path, { stable })].map((line) => line.text);
}

function assertRotateLinearOrDefer(
  label: string,
  before: CutPointOutcome<string[]>,
  after: CutPointOutcome<string[]>,
  runs: readonly {
    cutPoint: { index: number; op: string; target: string };
    fired: boolean;
    outcome: CutPointOutcome<string[]>;
  }[],
): void {
  assert.ok(runs.length > 0, `${label}: no cut points ran`);
  const failures: string[] = [];
  for (const run of runs) {
    assert.equal(run.fired, true, `${label}: cut #${run.cutPoint.index} did not fire`);
    if (!run.outcome.ok) {
      if (!run.outcome.message.includes("ledger rotated while reading")) {
        failures.push(`cut #${run.cutPoint.index} (${run.cutPoint.op}): ${run.outcome.message}`);
      }
      continue;
    }
    const got = JSON.stringify(run.outcome.value);
    const b = before.ok ? JSON.stringify(before.value) : "";
    const a = after.ok ? JSON.stringify(after.value) : "";
    if (got !== b && got !== a) {
      failures.push(
        `cut #${run.cutPoint.index} (${run.cutPoint.op}): split read ${got}; expected ${b} OR ${a}`,
      );
    }
  }
  assert.equal(failures.length, 0, `${label} failed:\n${failures.join("\n")}`);
}

void test("ledgerLines stable=false is live and linearizable under M1 first creation", () => {
  const report = runCutPointMatrix(
    emptyLedgerSandbox,
    (ledger) => readTexts(ledger, false),
    (ledger) => mutateLedgerFirstCreate(ledger, FIRST_ROW),
  );
  assert.ok(report.cutPoints.length >= 3);
  assertLiveness(report);
  assertLinearizable(report);
});

void test("ledgerLines stable=true is live and linearizable under M1 first creation", () => {
  const report = runCutPointMatrix(
    emptyLedgerSandbox,
    (ledger) => readTexts(ledger, true),
    (ledger) => mutateLedgerFirstCreate(ledger, FIRST_ROW),
  );
  assert.ok(report.cutPoints.length >= 4);
  assertLiveness(report);
  assertLinearizable(report);
});

void test("ledgerLines stable=true cleanly defers or linearizes under M2 archive rotation", () => {
  let seq = 0;
  const report = runCutPointMatrix(
    existingLedgerSandbox,
    (ledger) => readTexts(ledger, true),
    (ledger) => mutateLedgerRotate(ledger, ARCHIVE_ROW, ACTIVE_ROW, ++seq),
  );
  assert.ok(report.cutPoints.length >= 3);
  assertRotateLinearOrDefer("ledgerLines M2", report.before, report.after, report.runs);
  assert.ok(
    report.runs.some(
      (run) =>
        run.fired &&
        !run.outcome.ok &&
        run.outcome.message.includes("ledger rotated while reading"),
    ),
  );
});

void test("ledgerLines terminates cleanly under persistent M2 rotation", () => {
  const result = runPersistentMutation(
    existingLedgerSandbox,
    (ledger) => readTexts(ledger, true),
    (ledger, _root, iteration) =>
      mutateLedgerRotate(
        ledger,
        ARCHIVE_ROW,
        `{"event":"note","id":"rot-${iteration}"}\n`,
        iteration,
      ),
    16,
  );
  assert.equal(result.outcome.ok, false);
  assert.ok(result.outcome.message.includes("ledger rotated while reading"));
});

void test("requireNoFastRuns is live and linearizable under M1 first creation with a fast usage row", () => {
  const report = runCutPointMatrix(
    tickSandbox,
    ({ ledger, env }) => {
      requireNoFastRuns(undefined, new Map(), ledger, new Set(["t-1"]), { env });
      return "ok";
    },
    ({ ledger }) => mutateLedgerFirstCreate(ledger, FAST_USAGE_ROW),
  );
  assert.ok(report.cutPoints.length >= 3);
  for (const run of report.runs) {
    assert.equal(run.fired, true, `cut #${run.cutPoint.index} did not fire`);
    assert.ok(
      !(!run.outcome.ok && run.outcome.message.includes("ledger rotated while reading")),
      `cut #${run.cutPoint.index} (${run.cutPoint.op} ${run.cutPoint.target}): spurious defer: ${run.outcome.ok ? "" : run.outcome.message}`,
    );
  }
  assertLinearizable(report);
});

void test("requireNoFastRuns defers when both active ledger and archive appear from empty (R1)", () => {
  const report = runCutPointMatrix(
    tickSandbox,
    ({ ledger, env }) => {
      requireNoFastRuns(undefined, new Map(), ledger, new Set(["t-1"]), { env });
      return "ok";
    },
    ({ ledger }) => mutateLedgerRotate(ledger, ARCHIVE_ROW, ACTIVE_ROW, 1),
  );
  assert.ok(report.cutPoints.length >= 3);
  const lstatRuns = report.runs.filter((r) => r.cutPoint.op === "lstatSync");
  assert.ok(lstatRuns.length >= 2, "expected pre-named and final lstatSync cut points");
  for (const run of lstatRuns) {
    assert.equal(run.fired, true);
    assert.equal(run.outcome.ok, false);
    assert.ok(run.outcome.message.includes("ledger rotated while reading"));
  }
  for (const run of report.runs) {
    assert.equal(run.fired, true);
    if (!run.outcome.ok) {
      assert.ok(run.outcome.message.includes("ledger rotated while reading"));
    }
  }
});

void test("requireNoFastRuns calls afterRead at most once across first-creation retry (R2)", () => {
  const box = tickSandbox();
  try {
    let calls = 0;
    requireNoFastRuns(undefined, new Map(), box.state.ledger, new Set(["t-1"]), {
      env: box.state.env,
      afterRead: () => {
        calls++;
        mutateLedgerFirstCreate(box.state.ledger, FIRST_ROW);
      },
    });
    assert.equal(calls, 1);
  } finally {
    box.cleanup();
  }
});

void test("requireNoFastRuns terminates cleanly under persistent M1/M2 churn", () => {
  const result = runPersistentMutation(
    tickSandbox,
    ({ ledger, env }) => {
      requireNoFastRuns(undefined, new Map(), ledger, new Set(["t-1"]), { env });
      return "ok";
    },
    ({ ledger }, _root, iteration) => {
      if (iteration === 1) mutateLedgerFirstCreate(ledger, '{"event":"note","id":"init"}\n');
      else mutateLedgerRotate(ledger, ARCHIVE_ROW, '{"event":"note","id":"next"}\n', iteration);
    },
    16,
  );
  assert.equal(result.outcome.ok, false);
  assert.ok(result.outcome.message.includes("ledger rotated while reading"));
});
