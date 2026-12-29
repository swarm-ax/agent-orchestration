import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { cellOf } from "./item-meta.ts";
import { forgeRefs, planRepo } from "./plan-fields.ts";
import { scanPlan } from "./plan-file.ts";
import { itemsLayout } from "./table.ts";

const D3_STEP = 16;
const D3_RATIO_LIMIT = 45;

function writeD3Plan(dir: string, size: number): string {
  const path = join(dir, `d3_scale_${size}.md`);
  const repeated = "[x] ".repeat(4000 * size);
  const definition = "a".repeat(4000 * size);
  const content = [
    "# Plan",
    "",
    "Repo: other/beta",
    "",
    "## Current state",
    "",
    "| ID | Item | State | PR / issue | Needs owner | After | Next | Notes |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    `| a | Work | pending | ${repeated} | no | | | |`,
    "",
    `[x]: https://gitlab/team/${definition}`,
    "",
  ].join("\n");
  writeFileSync(path, content, "utf8");
  return path;
}

function scanOnce(path: string): number {
  const start = process.cpuUsage();
  const plan = scanPlan(path);
  const layout = itemsLayout(plan);
  assert.ok(layout !== undefined);
  const fallback = planRepo(plan, undefined);
  const matches = layout.rows.filter((row) =>
    forgeRefs(cellOf(row, layout.columns, "ref"), fallback, 200).refs.has("acme/alpha#42"),
  );
  const elapsed = process.cpuUsage(start);
  assert.deepEqual(matches, []);
  return (elapsed.user + elapsed.system) / 1e6;
}

void test("plan with repeated reference and long definition is read in linear time", () => {
  const dir = mkdtempSync(join(tmpdir(), "plans-d3-linear-"));
  try {
    const smallPath = writeD3Plan(dir, 1);
    const fullPath = writeD3Plan(dir, D3_STEP);
    let small = Number.POSITIVE_INFINITY;
    let full = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 3; i++) {
      small = Math.min(small, scanOnce(smallPath));
      full = Math.min(full, scanOnce(fullPath));
      if (full > 1.0) break;
    }
    assert.ok(full < 1.0, `d3 plan read used ${full.toFixed(3)}s CPU: not linear`);
    if (full >= 0.02) {
      const ratio = full / Math.max(small, 1e-4);
      assert.ok(
        ratio < D3_RATIO_LIMIT,
        `${D3_STEP}x the d3 plan took ${ratio.toFixed(1)}x the CPU`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
