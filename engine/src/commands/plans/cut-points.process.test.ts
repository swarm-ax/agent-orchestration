import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  assertLinearizable,
  assertLiveness,
  assertSafety,
  makeCutPointTempDir,
  mutatePlanAtomicRewrite,
  runCutPointMatrix,
  runCutPointMatrixAsync,
  runPersistentMutation,
  runPersistentMutationAsync,
} from "../../../tooling/concurrency/cut-points.ts";
import { planLookupCommand, planReadyCommand, readPlanTable } from "../../ctx-cli-plan.ts";
import { emptyItem, nextClock, PlanCatalog } from "../../plan-catalog/entry.ts";
import { digest } from "../../plan-catalog/projection.ts";
import { tryLockDb } from "../shared/lock-db.ts";
import { scanPlan, viewPlan } from "./plan-file.ts";

const PLAN_V1 = [
  "# Plan",
  "",
  "## Current state",
  "",
  "<!-- orch:items:start -->",
  "| ID | Item | State | Needs owner | PR/Issue |",
  "| --- | --- | --- | --- | --- |",
  "| a | First title | pending | no | #101 |",
  "<!-- orch:items:end -->",
  "",
  "Prose v1.",
  "",
].join("\n");

const PLAN_V2_PROSE = PLAN_V1.replace("Prose v1.", "Prose v2 from sibling.");
const PLAN_V2_TABLE = PLAN_V1.replace("First title", "Sibling title").replace(
  "Prose v1.",
  "Prose v2.",
);
const PLAN_COMMIT = PLAN_V1.replace("| pending |", "| done |");

function planBox(content = PLAN_V1) {
  const box = makeCutPointTempDir("ao-cut-plan-");
  const plan = join(box.root, "plan.md");
  const db = join(box.root, "plan.catalog.sqlite");
  writeFileSync(plan, content, "utf8");
  return { root: box.root, state: { plan, db }, cleanup: box.cleanup };
}

function catalogBox(content = PLAN_V1, syncFirst = false) {
  const box = makeCutPointTempDir("ao-cut-catalog-");
  const plans = join(box.root, "plans");
  mkdirSync(plans, { recursive: true });
  const plan = join(plans, "plan.md");
  const db = join(box.root, "plan.catalog.sqlite");
  writeFileSync(plan, content, "utf8");
  if (syncFirst) {
    const catalog = new PlanCatalog(plans, db);
    try {
      assert.equal(catalog.sync("plan.md").status, "synced");
    } finally {
      catalog.close();
    }
  }
  return { root: box.root, state: { plans, plan, db }, cleanup: box.cleanup };
}

function withCatalog<T>(state: { plans: string; db: string }, fn: (catalog: PlanCatalog) => T): T {
  const catalog = new PlanCatalog(state.plans, state.db);
  try {
    return fn(catalog);
  } finally {
    catalog.close();
  }
}

void test("viewPlan and scanPlan are live and linearizable under M3 atomic rewrite", () => {
  for (const [name, reader] of [
    ["viewPlan", (plan: string) => viewPlan(plan).plain],
    ["scanPlan", (plan: string) => scanPlan(plan).plain],
  ] as const) {
    const report = runCutPointMatrix(
      () => planBox(),
      ({ plan }) => reader(plan),
      ({ plan }) => mutatePlanAtomicRewrite(plan, PLAN_V2_TABLE),
    );
    assert.ok(report.cutPoints.length >= 2, `${name} discovered cut points`);
    assertLiveness(report);
    assertLinearizable(report);
  }
});

void test("viewPlan defers cleanly under persistent M3 atomic rewrites", () => {
  const result = runPersistentMutation(
    () => planBox(),
    ({ plan }) => viewPlan(plan).plain,
    ({ plan }, _root, iteration) =>
      mutatePlanAtomicRewrite(plan, PLAN_V1.replace("Prose v1.", `Prose v${iteration}.`)),
    32,
  );
  assert.equal(result.outcome.ok, false);
  assert.ok(result.outcome.message.includes("plan changed"));
});

void test("readPlanTable, planLookupCommand, and planReadyCommand are live and linearizable under M3", async () => {
  const tableReport = await runCutPointMatrixAsync(
    () => planBox(),
    async ({ plan }) => {
      const res = await readPlanTable(plan);
      return { order: res.order, title: res.state.a?.fields.item?.value };
    },
    ({ plan }) => mutatePlanAtomicRewrite(plan, PLAN_V2_TABLE),
  );
  assert.ok(tableReport.cutPoints.length >= 2);
  assertLiveness(tableReport);
  assertLinearizable(tableReport);

  const lookupReport = await runCutPointMatrixAsync(
    () => planBox(),
    async ({ plan }) => {
      const parsed = JSON.parse(
        await planLookupCommand({ file: plan, ref: "#101", json: true }),
      ) as Record<string, unknown>;
      return { ...parsed, file: "<plan.md>" };
    },
    ({ plan }) => mutatePlanAtomicRewrite(plan, PLAN_V2_TABLE),
  );
  assert.ok(lookupReport.cutPoints.length >= 2);
  assertLiveness(lookupReport);
  assertLinearizable(lookupReport);

  const readyReport = await runCutPointMatrixAsync(
    () => planBox(),
    async ({ plan }) => {
      const parsed = JSON.parse(await planReadyCommand({ file: plan, json: true })) as Record<
        string,
        unknown
      >;
      return { ...parsed, file: "<plan.md>" };
    },
    ({ plan }) => mutatePlanAtomicRewrite(plan, PLAN_V2_TABLE),
  );
  assert.ok(readyReport.cutPoints.length >= 2);
  assertLiveness(readyReport);
  assertLinearizable(readyReport);

  const persist = await runPersistentMutationAsync(
    () => planBox(),
    async ({ plan }) => readPlanTable(plan),
    ({ plan }, _root, iteration) =>
      mutatePlanAtomicRewrite(plan, PLAN_V1.replace("Prose v1.", `Prose churn ${iteration}.`)),
    32,
  );
  assert.equal(persist.outcome.ok, false);
  assert.ok(persist.outcome.message.includes("Markdown changed while being read"));
});

void test("PlanCatalog scan and sync are live and linearizable under M3 atomic rewrite", () => {
  const scanReport = runCutPointMatrix(
    () => catalogBox(),
    (state) => withCatalog(state, (catalog) => catalog.scan()),
    ({ plan }) => mutatePlanAtomicRewrite(plan, PLAN_V2_TABLE),
  );
  assert.ok(scanReport.cutPoints.length >= 2);
  assertLiveness(scanReport);
  assertLinearizable(scanReport);

  const syncReport = runCutPointMatrix(
    () => catalogBox(),
    (state) => withCatalog(state, (catalog) => catalog.sync("plan.md")),
    ({ plan }) => mutatePlanAtomicRewrite(plan, PLAN_V2_TABLE),
  );
  assert.ok(syncReport.cutPoints.length >= 2);
  assertLiveness(syncReport);
  assertLinearizable(syncReport);
  for (const run of syncReport.runs) {
    assert.equal(run.fired, true);
    assert.equal(run.outcome.ok && run.outcome.value.status, "synced");
  }
});

void test("PlanCatalog update preserves linearizable cell/SQLite state and enterMarkdownRollback retries cleanly (F2)", () => {
  const clock = nextClock("agent-cut", 50);
  const delta = { a: { ...emptyItem(), fields: { state: { value: "ready", clock } } } };
  const updateReport = runCutPointMatrix(
    () => catalogBox(PLAN_V1, true),
    (state) => {
      const status = withCatalog(state, (catalog) => catalog.update("plan.md", delta));
      const disk = readFileSync(state.plan, "utf8");
      const persisted = withCatalog(
        state,
        (catalog) => catalog.state("plan.md")?.a?.fields.state?.value,
      );
      return { status, disk, persisted };
    },
    ({ plan }) => mutatePlanAtomicRewrite(plan, PLAN_V2_PROSE),
  );
  assert.ok(updateReport.cutPoints.length >= 2);
  const firstStageIdx = updateReport.cutPoints.findIndex((c) => c.target.includes(".orch-plan-"));
  const renameIdx = updateReport.cutPoints.findIndex(
    (c) => c.op === "renameSync" && c.target.includes(".orch-plan-"),
  );
  const afterUpdateReadIdx = updateReport.cutPoints.findIndex(
    (c, i) =>
      i > renameIdx &&
      c.op === "readFileSync" &&
      c.target.endsWith("/plan.md") &&
      i === updateReport.cutPoints.findLastIndex((x) => x.op === "readFileSync"),
  );
  assert.ok(firstStageIdx > 0);
  assert.ok(renameIdx > firstStageIdx);
  assert.ok(afterUpdateReadIdx > renameIdx);
  for (const run of updateReport.runs) {
    assert.equal(run.fired, true);
    assert.equal(run.outcome.ok, true);
    const { status, disk, persisted } = run.outcome.value;
    const inReplaceCheckedRead =
      run.cutPoint.index >= firstStageIdx && run.cutPoint.index < renameIdx;
    if (!inReplaceCheckedRead && status.status === "deferred") {
      assert.ok(!status.reason.includes("Markdown changed while being read"), status.reason);
    }
    if (run.cutPoint.index === afterUpdateReadIdx) {
      assert.equal(status.status, "synced");
      assert.equal(persisted, "ready");
      assert.equal(disk, PLAN_V2_PROSE);
    } else if (run.cutPoint.index > afterUpdateReadIdx) {
      assert.equal(status.status, "synced");
      assert.equal(persisted, "ready");
      assert.equal(disk, PLAN_V1.replace("| pending |", "| ready |"));
    } else if (run.cutPoint.index === renameIdx) {
      assert.equal(status.status, "synced");
      assert.equal(persisted, "ready");
      assert.equal(disk, PLAN_V1.replace("| pending |", "| ready |"));
    } else if (status.status === "synced") {
      assert.equal(persisted, "ready");
      assert.ok(disk.includes("| a | First title | ready | no | #101 |"));
      assert.ok(disk.includes("Prose v2 from sibling."));
    } else {
      assert.equal(disk, PLAN_V2_PROSE);
      assert.equal(persisted, "ready");
    }
  }

  const rollbackReport = runCutPointMatrix(
    () => catalogBox(PLAN_V1, true),
    (state) => withCatalog(state, (catalog) => catalog.enterMarkdownRollback("plan.md")),
    ({ plan }) => mutatePlanAtomicRewrite(plan, PLAN_V2_PROSE),
  );
  assert.ok(rollbackReport.cutPoints.length >= 2);
  for (const run of rollbackReport.runs) {
    assert.equal(run.fired, true);
    assert.equal(run.outcome.ok, true);
    assert.equal(run.outcome.value.status, "deferred");
    assert.ok(
      !run.outcome.value.reason.includes("Markdown changed while being read"),
      run.outcome.value.reason,
    );
  }
});

void test("PlanCatalog commit holds cooperative lock at renameSync and fails closed on all other M3 cuts (F1)", () => {
  const baseDigest = digest(Buffer.from(PLAN_V1, "utf8"));
  const report = runCutPointMatrix(
    () => catalogBox(PLAN_V1, true),
    (state) => {
      const status = withCatalog(state, (catalog) =>
        catalog.commit("plan.md", baseDigest, PLAN_COMMIT),
      );
      const disk = readFileSync(state.plan, "utf8");
      const persisted = withCatalog(
        state,
        (catalog) => catalog.state("plan.md")?.a?.fields.state?.value,
      );
      return { status, disk, persisted };
    },
    ({ plan }) => {
      mutatePlanAtomicRewrite(plan, PLAN_V2_TABLE);
    },
  );
  const renameIdx = report.cutPoints.findIndex(
    (c) => c.op === "renameSync" && c.target.includes(".orch-plan-"),
  );
  const commitStageIdx = report.cutPoints.findIndex((c) => c.target.includes(".orch-plan-"));
  assert.ok(commitStageIdx > 0);
  assert.ok(renameIdx > commitStageIdx);

  let heldAtRename: boolean | undefined;
  const lockCheck = runCutPointMatrix(
    () => catalogBox(PLAN_V1, true),
    (state) => withCatalog(state, (catalog) => catalog.commit("plan.md", baseDigest, PLAN_COMMIT)),
    ({ plan }, _root, cut) => {
      if (cut?.index !== renameIdx) return;
      const probe = tryLockDb(`${plan}.items.lock.sqlite`);
      if (probe !== undefined) {
        probe.release();
        heldAtRename = false;
      } else {
        heldAtRename = true;
      }
    },
  );
  const renameRun = lockCheck.runs.find((r) => r.cutPoint.index === renameIdx);
  assert.ok(renameRun !== undefined && renameRun.fired);
  assert.equal(heldAtRename, true);
  const commitAtRename = report.runs[renameIdx];
  assert.ok(commitAtRename !== undefined && commitAtRename.fired && commitAtRename.outcome.ok);
  assert.equal(commitAtRename.outcome.value.status.status, "synced");
  assert.equal(commitAtRename.outcome.value.persisted, "done");
  assert.equal(commitAtRename.outcome.value.disk, PLAN_COMMIT);

  const afterCommitReadIdx = report.cutPoints.findIndex(
    (c, i) =>
      i > renameIdx &&
      c.op === "readFileSync" &&
      c.target.endsWith("/plan.md") &&
      i === report.cutPoints.findLastIndex((x) => x.op === "readFileSync"),
  );
  assert.ok(afterCommitReadIdx > renameIdx);
  const checkedRuns = report.runs.filter(
    (r) => r.cutPoint.index !== renameIdx && r.cutPoint.index < afterCommitReadIdx,
  );
  const checkedReport = { ...report, runs: checkedRuns };
  assertSafety(checkedReport, (outcome) => {
    if (!outcome.ok) return false;
    const { status, disk } = outcome.value;
    if (status.status === "synced" && disk.includes("First title")) return true;
    return disk.includes("| done |") && !disk.includes("Sibling title");
  });
  for (const run of checkedRuns) {
    assert.equal(run.fired, true);
    assert.equal(run.outcome.ok, true);
    const { status, disk } = run.outcome.value;
    assert.equal(status.status, "deferred");
    const inReplaceCheckedRead =
      run.cutPoint.index >= commitStageIdx && run.cutPoint.index < renameIdx;
    const allowed = inReplaceCheckedRead
      ? [
          "Markdown changed before commit",
          "Markdown changed before projection",
          "Markdown changed while being read",
        ]
      : [
          "Markdown changed before commit",
          "Markdown changed before projection",
          "Markdown changed after commit",
          "Markdown changed after projection",
        ];
    assert.ok(
      allowed.some((text) => status.reason.includes(text)),
      `unexpected reason: ${status.reason}`,
    );
    assert.equal(disk, PLAN_V2_TABLE);
  }
  const postReturnRuns = report.runs.filter((r) => r.cutPoint.index >= afterCommitReadIdx);
  assert.ok(postReturnRuns.length >= 1);
  for (const run of postReturnRuns) {
    assert.equal(run.fired, true);
    assert.equal(run.outcome.ok, true);
    assert.equal(run.outcome.value.status.status, "synced");
    assert.equal(run.outcome.value.persisted, "done");
    assert.equal(
      run.outcome.value.disk,
      run.cutPoint.index === afterCommitReadIdx ? PLAN_V2_TABLE : PLAN_COMMIT,
    );
  }
});
