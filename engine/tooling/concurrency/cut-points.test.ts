import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs, {
  accessSync,
  closeSync,
  constants,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
  MutationBudgetExceededError,
  runCutPointMatrix,
  runCutPointMatrixAsync,
  runPersistentMutation,
  runPersistentMutationAsync,
  TRANSIENT_DEFER_RE,
} from "./cut-points.ts";

void test("discoverCutPoints records fs ops including existsSync/accessSync, deduplicates readSync, and emits pre+post child_process and sqlite cuts", () => {
  const result = discoverCutPoints(
    () => {
      const box = makeCutPointTempDir("ao-cut-discover-");
      const file = join(box.root, "sample.txt");
      writeFileSync(file, "abcdefghij", "utf8");
      const dbPath = join(box.root, "state.sqlite");
      return { root: box.root, state: { file, dbPath }, cleanup: box.cleanup };
    },
    ({ file, dbPath }, root) => {
      assert.equal(existsSync(file), true);
      accessSync(file, constants.R_OK);
      const fd = openSync(file, "r");
      try {
        const buf = Buffer.alloc(3);
        readSync(fd, buf, 0, 3, 0);
        readSync(fd, buf, 0, 3, 3);
        readSync(fd, buf, 0, 3, 6);
      } finally {
        closeSync(fd);
      }
      spawnSync(process.execPath, ["-e", ""], { cwd: root, encoding: "utf8" });
      execFileSync(process.execPath, ["-e", ""], { cwd: root, encoding: "utf8" });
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
  assert.equal(ops.filter((op) => op === "existsSync").length, 1);
  assert.equal(ops.filter((op) => op === "accessSync").length, 1);
  assert.equal(ops.filter((op) => op === "openSync").length, 1);
  assert.equal(ops.filter((op) => op === "readSync").length, 1);
  assert.equal(ops.filter((op) => op === "spawnSync:before").length, 1);
  assert.equal(ops.filter((op) => op === "spawnSync:after").length, 1);
  assert.equal(ops.filter((op) => op === "execFileSync:before").length, 1);
  assert.equal(ops.filter((op) => op === "execFileSync:after").length, 1);
  assert.equal(ops.filter((op) => op === "sqlite.exec:before").length, 1);
  assert.equal(ops.filter((op) => op === "sqlite.exec:after").length, 1);
  assert.ok(ops.indexOf("spawnSync:before") < ops.indexOf("spawnSync:after"));
  assert.ok(ops.indexOf("execFileSync:before") < ops.indexOf("execFileSync:after"));
  assert.ok(ops.indexOf("sqlite.exec:before") < ops.indexOf("sqlite.exec:after"));
});

void test("discoverCutPoints excludes symlinks pointing outside sandbox and external cwd execFileSync calls", () => {
  const outside = makeCutPointTempDir("ao-cut-outside-");
  try {
    const secret = join(outside.root, "secret.txt");
    writeFileSync(secret, "outside", "utf8");
    const result = discoverCutPoints(
      () => {
        const box = makeCutPointTempDir("ao-cut-escape-");
        const link = join(box.root, "escape.txt");
        symlinkSync(secret, link);
        return { root: box.root, state: { link, outsideRoot: outside.root }, cleanup: box.cleanup };
      },
      ({ link, outsideRoot }) => {
        const text = readFileSync(link, "utf8");
        execFileSync(process.execPath, ["-e", ""], { cwd: outsideRoot, encoding: "utf8" });
        return text;
      },
    );
    assert.equal(result.outcome.ok, true);
    assert.equal(result.outcome.value, "outside");
    assert.deepEqual(result.cutPoints, []);
  } finally {
    outside.cleanup();
  }
});

void test("oracles fail loudly on zero cut points and on unfired cuts unless explicitly allowed", () => {
  const emptyReport = {
    cutPoints: [],
    before: { ok: true as const, value: "ok" },
    after: { ok: true as const, value: "ok" },
    runs: [],
  };
  assert.throws(() => assertLiveness(emptyReport), /discovered 0 cut points/u);
  assert.throws(() => assertLinearizable(emptyReport), /discovered 0 cut points/u);
  assert.throws(() => assertSafety(emptyReport, () => false), /discovered 0 cut points/u);

  const unfiredReport = {
    cutPoints: [{ index: 0, op: "readFileSync", target: "/a" }],
    before: { ok: true as const, value: "ok" },
    after: { ok: true as const, value: "ok" },
    runs: [
      {
        cutPoint: { index: 0, op: "readFileSync", target: "/a" },
        fired: false,
        outcome: { ok: true as const, value: "ok" },
      },
    ],
  };
  assert.throws(() => assertLiveness(unfiredReport), /cut point\(s\) did not fire/u);
  assert.throws(() => assertLinearizable(unfiredReport), /cut point\(s\) did not fire/u);
  assert.throws(() => assertSafety(unfiredReport, () => false), /cut point\(s\) did not fire/u);
  assertLiveness(unfiredReport, { allowUnfired: true });
  assertLinearizable(unfiredReport, { allowUnfired: true });
  assertSafety(unfiredReport, () => false, { allowUnfired: true });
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
      const existsBefore = existsSync(ledger);
      const existsAfter = existsSync(ledger);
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

void test("persistent mutation throws MutationBudgetExceededError on unbounded retry and passes bounded retry", () => {
  const unbounded = runPersistentMutation(
    () => {
      const box = makeCutPointTempDir("ao-cut-unbounded-");
      const plan = join(box.root, "plan.md");
      writeFileSync(plan, "v0", "utf8");
      return { root: box.root, state: plan, cleanup: box.cleanup };
    },
    (plan) => {
      let previous = readFileSync(plan, "utf8");
      for (;;) {
        const next = readFileSync(plan, "utf8");
        if (next === previous) return next;
        previous = next;
      }
    },
    (plan, _root, iteration) => mutatePlanAtomicRewrite(plan, `v${iteration}`),
    5,
  );
  assert.equal(unbounded.mutations, 5);
  assert.equal(unbounded.outcome.ok, false);
  assert.ok(unbounded.outcome.error instanceof MutationBudgetExceededError);

  const bounded = runPersistentMutation(
    () => {
      const box = makeCutPointTempDir("ao-cut-bounded-");
      const plan = join(box.root, "plan.md");
      writeFileSync(plan, "v0", "utf8");
      return { root: box.root, state: plan, cleanup: box.cleanup };
    },
    (plan) => {
      for (let attempt = 1; attempt <= 2; attempt++) {
        const first = readFileSync(plan, "utf8");
        const second = readFileSync(plan, "utf8");
        if (first === second) return first;
      }
      throw new Error("bounded defer");
    },
    (plan, _root, iteration) => mutatePlanAtomicRewrite(plan, `v${iteration}`),
    10,
  );
  assert.equal(bounded.mutations, 4);
  assert.equal(bounded.outcome.ok, false);
  assert.equal(bounded.outcome.message, "bounded defer");
});

void test("overlapping async runs serialize safely and restore node:fs completely", async () => {
  const originalReadFileSync = fs.readFileSync;
  const makeSetup = () => {
    const box = makeCutPointTempDir("ao-cut-async-");
    const plan = join(box.root, "plan.md");
    writeFileSync(plan, "a", "utf8");
    return { root: box.root, state: plan, cleanup: box.cleanup };
  };
  const [first, second] = await Promise.all([
    runCutPointMatrixAsync(
      makeSetup,
      async (plan) => {
        await Promise.resolve();
        return readFileSync(plan, "utf8");
      },
      (plan) => mutatePlanAtomicRewrite(plan, "b"),
    ),
    runPersistentMutationAsync(
      makeSetup,
      async (plan) => {
        await Promise.resolve();
        readFileSync(plan, "utf8");
        return readFileSync(plan, "utf8");
      },
      (plan, _root, iteration) => mutatePlanAtomicRewrite(plan, `v${iteration}`),
      4,
    ),
  ]);
  assertLiveness(first);
  assertLinearizable(first);
  assert.equal(second.mutations, 2);
  assert.equal(second.outcome.ok, true);
  assert.equal(fs.readFileSync, originalReadFileSync);

  const nested = runCutPointMatrix(
    makeSetup,
    () => {
      const inner = discoverCutPoints(makeSetup, (plan) => readFileSync(plan, "utf8"));
      return inner.outcome.ok ? "nested" : inner.outcome.message;
    },
    () => {},
  );
  assert.equal(nested.before.ok, false);
  assert.match(nested.before.message, /Concurrent cut-point interceptor already active/u);
  assert.equal(fs.readFileSync, originalReadFileSync);
});
