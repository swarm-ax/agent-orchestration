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
import { pythonRegex } from "../../parity/regex.ts";
import { emptyItem, nextClock, PlanCatalog } from "../../plan-catalog/entry.ts";
import { digest } from "../../plan-catalog/projection.ts";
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
  assert.match(result.outcome.message, pythonRegex("plan changed"));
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
  assert.match(persist.outcome.message, pythonRegex("Markdown changed while being read"));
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
    if (!run.fired) continue;
    assert.equal(run.outcome.ok && run.outcome.value.status, "synced");
  }
});

void test("PlanCatalog update and enterMarkdownRollback never emit transient read errors under M3", () => {
  const clock = nextClock("agent-cut", 50);
  const delta = {
    a: {
      ...emptyItem(),
      fields: { state: { value: "ready", clock } },
    },
  };
  const updateReport = runCutPointMatrix(
    () => catalogBox(PLAN_V1, true),
    (state) => {
      const status = withCatalog(state, (catalog) => catalog.update("plan.md", delta));
      return { status, hasProseV2: readFileSync(state.plan, "utf8").includes("Prose v2") };
    },
    ({ plan }) => mutatePlanAtomicRewrite(plan, PLAN_V2_PROSE),
  );
  assert.ok(updateReport.cutPoints.length >= 2);
  const firstStageIdx = updateReport.cutPoints.findIndex((c) => c.target.includes(".orch-plan-"));
  assert.ok(firstStageIdx > 0);
  for (const run of updateReport.runs) {
    if (!run.fired) continue;
    assert.equal(run.outcome.ok, true);
    if (run.cutPoint.index < firstStageIdx) {
      assert.doesNotMatch(
        run.outcome.value.status.status === "deferred" ? run.outcome.value.status.reason : "",
        pythonRegex("Markdown changed while being read"),
      );
    }
    if (run.outcome.value.status.status === "deferred") {
      assert.equal(run.outcome.value.hasProseV2, true);
    }
  }

  const rollbackReport = runCutPointMatrix(
    () => catalogBox(PLAN_V1, true),
    (state) => withCatalog(state, (catalog) => catalog.enterMarkdownRollback("plan.md")),
    ({ plan }) => mutatePlanAtomicRewrite(plan, PLAN_V2_PROSE),
  );
  assert.ok(rollbackReport.cutPoints.length >= 2);
  for (const run of rollbackReport.runs) {
    if (!run.fired) continue;
    assert.equal(run.outcome.ok, true);
    assert.equal(run.outcome.value.status, "deferred");
    assert.doesNotMatch(run.outcome.value.reason, pythonRegex("Markdown changed while being read"));
  }
});

void test("PlanCatalog commit fails closed under concurrent M3 edit and never overwrites it", () => {
  const baseDigest = digest(Buffer.from(PLAN_V1, "utf8"));
  const report = runCutPointMatrix(
    () => catalogBox(PLAN_V1, true),
    (state) => {
      const status = withCatalog(state, (catalog) =>
        catalog.commit("plan.md", baseDigest, PLAN_COMMIT),
      );
      return { status, disk: readFileSync(state.plan, "utf8") };
    },
    ({ plan }) => mutatePlanAtomicRewrite(plan, PLAN_V2_TABLE),
  );
  assert.ok(report.cutPoints.length >= 2);
  const lockedReport = {
    ...report,
    runs: report.runs.filter((run) => run.cutPoint.op !== "renameSync"),
  };
  assertSafety(lockedReport, (outcome) => {
    if (!outcome.ok) return false;
    const { status, disk } = outcome.value;
    if (status.status === "synced" && disk.includes("First title")) return true;
    return disk.includes("| done |") && !disk.includes("Sibling title");
  });
  const commitStageIdx = report.cutPoints.findIndex((c) => c.target.includes(".orch-plan-"));
  assert.ok(commitStageIdx > 0);
  for (const run of lockedReport.runs) {
    if (!run.fired || !run.outcome.ok) continue;
    const { status, disk } = run.outcome.value;
    if (status.status === "deferred") {
      const pattern =
        run.cutPoint.index < commitStageIdx
          ? pythonRegex("Markdown changed (?:before|after) (?:commit|projection)")
          : pythonRegex("Markdown changed (?:before|after|while) (?:commit|projection|being read)");
      assert.match(status.reason, pattern);
      assert.equal(disk, PLAN_V2_TABLE);
    }
  }
});
