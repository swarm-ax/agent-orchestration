import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import {
  assertLinearizable,
  assertLiveness,
  assertSafety,
  discoverCutPoints,
  makeCutPointTempDir,
  mutateLedgerFirstCreate,
  mutateLedgerRotate,
  mutatePlanAtomicRewrite,
  runCutPointMatrix,
  runCutPointMatrixAsync,
  runPersistentMutation,
  runPersistentMutationAsync,
  TRANSIENT_DEFER_RE,
} from "./cut-points.ts";

void test("discoverCutPoints records fs ops, deduplicates consecutive readSync, and intercepts child_process and sqlite BEGIN IMMEDIATE", () => {
  const result = discoverCutPoints(
    () => {
      const box = makeCutPointTempDir("ao-cut-discover-");
      const file = join(box.root, "sample.txt");
      writeFileSync(file, "abcdefghij", "utf8");
      const dbPath = join(box.root, "state.sqlite");
      return { root: box.root, state: { file, dbPath }, cleanup: box.cleanup };
    },
    ({ file, dbPath }) => {
      const fd = openSync(file, "r");
      try {
        const buf = Buffer.alloc(3);
        readSync(fd, buf, 0, 3, 0);
        readSync(fd, buf, 0, 3, 3);
        readSync(fd, buf, 0, 3, 6);
      } finally {
        closeSync(fd);
      }
      spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
      const db = new DatabaseSync(dbPath);
      try {
        db.exec("BEGIN IMMEDIATE");
        db.exec("COMMIT");
      } finally {
        db.close();
      }
      return readFileSync(file, "utf8");
    },
  );
  assert.equal(result.outcome.ok, true);
  assert.equal(result.outcome.value, "abcdefghij");
  const ops = result.cutPoints.map((c) => c.op);
  assert.equal(ops.filter((op) => op === "openSync").length, 1);
  assert.equal(ops.filter((op) => op === "readSync").length, 1);
  assert.equal(ops.filter((op) => op === "spawnSync").length, 1);
  assert.equal(ops.filter((op) => op === "sqlite.exec").length, 1);
  assert.ok(result.cutPoints.some((c) => c.op === "sqlite.exec" && c.target === "BEGIN IMMEDIATE"));
});

void test("runCutPointMatrix catches non-linearizable split reads and liveness failures", () => {
  const report = runCutPointMatrix(
    () => {
      const box = makeCutPointTempDir("ao-cut-split-");
      const plan = join(box.root, "plan.md");
      writeFileSync(plan, "v1", "utf8");
      return { root: box.root, state: plan, cleanup: box.cleanup };
    },
    (plan) => `${readFileSync(plan, "utf8")}:${readFileSync(plan, "utf8")}`,
    (plan) => mutatePlanAtomicRewrite(plan, "v2"),
  );
  assert.equal(report.before.ok && report.before.value, "v1:v1");
  assert.equal(report.after.ok && report.after.value, "v2:v2");
  assertLiveness(report);
  assert.throws(() => assertLinearizable(report), /got "v1:v2"; expected "v1:v1" OR "v2:v2"/u);
});

void test("assertLiveness flags transient defer messages and assertSafety flags stale approvals", () => {
  const transientReport = runCutPointMatrix(
    () => {
      const box = makeCutPointTempDir("ao-cut-transient-");
      const ledger = join(box.root, "ledger.jsonl");
      return { root: box.root, state: ledger, cleanup: box.cleanup };
    },
    (ledger) => {
      let existsBefore = false;
      try {
        readFileSync(ledger, "utf8");
        existsBefore = true;
      } catch {
        existsBefore = false;
      }
      let existsAfter = false;
      try {
        readFileSync(ledger, "utf8");
        existsAfter = true;
      } catch {
        existsAfter = false;
      }
      if (!existsBefore && existsAfter) throw new Error("ledger rotated while reading");
      return existsAfter ? "present" : "absent";
    },
    (ledger) => mutateLedgerFirstCreate(ledger, '{"event":"note"}'),
  );
  assert.match("ledger rotated while reading", TRANSIENT_DEFER_RE);
  assert.throws(() => assertLiveness(transientReport), /spurious transient defer/u);

  const safetyReport = runCutPointMatrix(
    () => {
      const box = makeCutPointTempDir("ao-cut-safety-");
      const ledger = join(box.root, "ledger.jsonl");
      writeFileSync(ledger, "active-1\n", "utf8");
      return { root: box.root, state: ledger, cleanup: box.cleanup };
    },
    (ledger) => {
      const first = readFileSync(ledger, "utf8");
      const second = readFileSync(ledger, "utf8");
      return first.includes("active-1") &&
        (second.includes("active-1") || second.includes("conflict-2"))
        ? "APPROVED"
        : "BLOCKED";
    },
    (ledger) => mutateLedgerRotate(ledger, "archived-1", "conflict-2", 1),
  );
  assert.throws(
    () =>
      assertSafety(
        safetyReport,
        (outcome, before) =>
          outcome.ok && before.ok && outcome.value === "APPROVED" && before.value === "APPROVED",
      ),
    /stale approval returned: "APPROVED"/u,
  );
});

void test("async matrix and persistent mutation enforce bounded execution", async () => {
  const asyncReport = await runCutPointMatrixAsync(
    () => {
      const box = makeCutPointTempDir("ao-cut-async-");
      const plan = join(box.root, "plan.md");
      writeFileSync(plan, "a", "utf8");
      return { root: box.root, state: plan, cleanup: box.cleanup };
    },
    async (plan) => {
      await Promise.resolve();
      return readFileSync(plan, "utf8");
    },
    (plan) => mutatePlanAtomicRewrite(plan, "b"),
  );
  assertLiveness(asyncReport);
  assertLinearizable(asyncReport);

  const syncPersist = runPersistentMutation(
    () => {
      const box = makeCutPointTempDir("ao-cut-persist-sync-");
      const plan = join(box.root, "plan.md");
      writeFileSync(plan, "v0", "utf8");
      return { root: box.root, state: plan, cleanup: box.cleanup };
    },
    (plan) => {
      readFileSync(plan, "utf8");
      return readFileSync(plan, "utf8");
    },
    (plan, _root, iteration) => mutatePlanAtomicRewrite(plan, `v${iteration}`),
    2,
  );
  assert.equal(syncPersist.mutations, 2);
  assert.equal(syncPersist.outcome.ok, true);

  const asyncPersist = await runPersistentMutationAsync(
    () => {
      const box = makeCutPointTempDir("ao-cut-persist-async-");
      const plan = join(box.root, "plan.md");
      writeFileSync(plan, "v0", "utf8");
      return { root: box.root, state: plan, cleanup: box.cleanup };
    },
    async (plan) => {
      await Promise.resolve();
      readFileSync(plan, "utf8");
      return readFileSync(plan, "utf8");
    },
    (plan, _root, iteration) => mutatePlanAtomicRewrite(plan, `v${iteration}`),
    2,
  );
  assert.equal(asyncPersist.mutations, 2);
  assert.equal(asyncPersist.outcome.ok, true);
});
