import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { parseTable } from "./boundary.ts";
import {
  computeReadyPlan,
  emptyItem,
  findOverlaps,
  lookupByRef,
  nextClock,
  normalizeRef,
  PlanCatalog,
} from "./entry.ts";
import type { Clock, PlanItem, PlanState } from "./entry.ts";
import { importTable, renderTable } from "./projection.ts";

const clock = nextClock("test", 10);

function item(values: Record<string, string>, stamp: Clock = clock): PlanItem {
  return {
    ...emptyItem(),
    fields: Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key, { value, clock: stamp }]),
    ),
  };
}

function temporary(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "orch-plan-queries-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, db: join(root, "catalog.sqlite"), file: join(root, "plan.md") };
}

void test("normalizeRef and lookupByRef match #N, PR-N, owner/repo#N, URLs and case-insensitively", () => {
  assert.equal(normalizeRef("#492")?.key, "#492");
  assert.equal(normalizeRef("pr-492")?.key, "#492");
  assert.equal(normalizeRef("PR#492")?.key, "#492");
  assert.equal(
    normalizeRef("Swarm-AX/Agent-Orchestration#492")?.key,
    "swarm-ax/agent-orchestration#492",
  );
  assert.equal(
    normalizeRef("https://github.com/Swarm-AX/agent-orchestration/pull/492?diff=split")?.key,
    "swarm-ax/agent-orchestration#492",
  );
  assert.equal(
    normalizeRef("https://github.com/org/repo/issues/606#issuecomment-1")?.key,
    "org/repo#606",
  );
  assert.equal(normalizeRef("—"), undefined);

  const state: PlanState = {
    "item-a": item({ state: "pending", item: "Lookup", prIssue: "#492" }),
    "item-b": item({ state: "in progress", item: "Qualified", prIssue: "org/repo#492" }),
    "item-c": item({
      state: "pending",
      item: "Other repo",
      prIssue: "https://github.com/other/repo/pull/492",
    }),
    "item-d": item({ state: "done", item: "PR style", prIssue: "PR-606, #700" }),
  };

  assert.deepEqual(
    lookupByRef(state, "#492").matches.map((match) => match.id),
    ["item-a", "item-b", "item-c"],
  );
  assert.deepEqual(
    lookupByRef(state, "PR-492").matches.map((match) => match.id),
    ["item-a", "item-b", "item-c"],
  );
  assert.deepEqual(
    lookupByRef(state, "org/repo#492").matches.map((match) => match.id),
    ["item-a", "item-b"],
  );
  assert.deepEqual(
    lookupByRef(state, "https://github.com/other/repo/issues/492").matches.map((match) => match.id),
    ["item-a", "item-c"],
  );
  assert.deepEqual(
    lookupByRef(state, "#606").matches.map((match) => match.id),
    ["item-d"],
  );
  assert.deepEqual(
    lookupByRef(state, "ITEM-B").matches.map((match) => match.id),
    ["item-b"],
  );
  assert.deepEqual(lookupByRef(state, "#999").matches, []);
});

void test("computeReadyPlan orders ready items by critical path length and surfaces overlaps", () => {
  const state: PlanState = {
    leaf: item({ state: "pending", item: "Standalone", prIssue: "org/repo#10" }),
    root: item({ state: "pending", item: "Start of chain", prIssue: "#10" }),
    mid: item({ state: "pending", item: "Middle", after: "root" }),
    end: item({ state: "pending", item: "End", after: "mid" }),
    other: item({ state: "pending", item: "Other repo", prIssue: "other/repo#10" }),
    finished: item({ state: "done", item: "Done", prIssue: "org/repo#10" }),
  };

  const advisory = computeReadyPlan(
    state,
    ["leaf", "root", "mid", "end", "other", "finished"],
    "advisory",
  );
  assert.deepEqual(
    advisory.ready.map((entry) => entry.id),
    ["root", "leaf", "other"],
  );
  assert.equal(advisory.ready[0]?.criticalPath, 2);
  assert.equal(advisory.hasCycle, false);
  assert.equal(advisory.blockedByOverlap, false);
  assert.deepEqual(advisory.overlaps, [
    { key: "org/repo#10", items: ["leaf", "root"] },
    { key: "other/repo#10", items: ["root", "other"] },
  ]);

  assert.deepEqual(findOverlaps(state, undefined, "off"), []);

  const hold = computeReadyPlan(state, undefined, "hold");
  assert.equal(hold.blockedByOverlap, true);
  assert.deepEqual(hold.overlaps, [
    { key: "org/repo#10", items: ["leaf", "root"] },
    { key: "other/repo#10", items: ["root", "other"] },
  ]);
});

void test("Markdown round-trip, concurrent prose + item edits and rollback preserve zero lost updates", (t) => {
  const { root, db, file } = temporary(t);
  const start = "<!-- orch:items:start -->";
  const end = "<!-- orch:items:end -->";
  const initial = [
    "# Plan",
    "",
    "## Current state",
    start,
    "| ID | Item | State | PR / issue | Needs owner |",
    "| --- | --- | --- | --- | --- |",
    "| A | First | pending | #492 | no |",
    "| B | Second | pending | #606 | no |",
    end,
    "## Notes",
    "original prose",
    "",
  ].join("\n");
  writeFileSync(file, initial);

  const parsed = parseTable(readFileSync(file));
  assert.ok(parsed);
  const imported = importTable(parsed, clock);
  const rendered = renderTable(parsed, imported);
  assert.equal(rendered.bytes.toString("utf8"), initial);

  let injectEdit = false;
  let reads = 0;
  const catalog = new PlanCatalog(root, db, {
    readBytes(path) {
      if (injectEdit && path === file) {
        reads += 1;
        if (reads === 3) {
          const current = readFileSync(path, "utf8");
          writeFileSync(path, current.replace("original prose", "concurrent prose edit"));
        }
      }
      return readFileSync(path);
    },
  });
  t.after(() => catalog.close());

  assert.equal(catalog.sync("plan.md").status, "synced");
  injectEdit = true;
  const updateResult = catalog.update("plan.md", { A: item({ state: "done" }) });
  assert.equal(updateResult.status, "deferred");
  assert.equal(catalog.sync("plan.md").status, "synced");
  const syncedText = readFileSync(file, "utf8");
  assert.ok(syncedText.includes("| done |"));
  assert.ok(syncedText.includes("concurrent prose edit"));

  const rollback = catalog.enterMarkdownRollback("plan.md");
  assert.equal(rollback.status, "deferred");
  assert.equal(catalog.update("plan.md", { B: item({ state: "done" }) }).status, "deferred");
  assert.ok(readFileSync(file, "utf8").includes("| B | Second | pending |"));
});
