import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { emptyItem, nextClock } from "./entry.ts";
import type { PlanItem, PlanState } from "./entry.ts";
import { computeReadyPlan } from "./queries.ts";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const clock = nextClock("test", 10);

function item(values: Record<string, string>): PlanItem {
  return {
    ...emptyItem(),
    fields: Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key, { value, clock }]),
    ),
  };
}

void test("completed and dropped rows do not trigger overlap and satisfy dependencies", () => {
  const state: PlanState = {
    "done-row": item({ state: "completed", item: "Done", prIssue: "acme/alpha#42" }),
    "drop-row": item({ state: "dropped", item: "Drop", prIssue: "acme/alpha#42" }),
    "dep-row": item({
      state: "pending",
      item: "Dependent",
      prIssue: "acme/alpha#42",
      after: "done-row, drop-row",
    }),
  };
  const result = computeReadyPlan(
    state,
    ["done-row", "drop-row", "dep-row"],
    "hold",
    undefined,
    "acme/alpha",
    "acme/alpha",
  );
  assert.deepEqual(result.overlaps, []);
  assert.equal(result.blockedByOverlap, false);
  assert.deepEqual(
    result.ready.map((entry) => entry.id),
    ["dep-row"],
  );
});

void test("plan ready handles astral states, long-s casefold, and configured state_prefixes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "orch-plan-states-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const planPath = join(root, "unicode-states.md");
  writeFileSync(
    planPath,
    [
      "# Unicode states",
      "## Current state",
      "| ID | Item | State | PR / issue | Needs owner |",
      "| --- | --- | --- | --- | --- |",
      "| astral-row | Astral | done\u{10400} | #1 | no |",
      "| longs-row | Long s | clo\u017fed | #2 | no |",
      "| custom-done | Custom | archived (superseded) | #3 | no |",
      "| default-done | Default | done | #4 | no |",
      "",
    ].join("\n"),
  );
  writeFileSync(
    `${planPath}.dispatch.json`,
    JSON.stringify({
      "launch-11111111111111111111111111111111": {
        item: "astral-row",
        step: "s1",
        state: "pending",
      },
      "launch-22222222222222222222222222222222": {
        item: "longs-row",
        step: "s2",
        state: "pending",
      },
      "launch-33333333333333333333333333333333": {
        item: "custom-done",
        step: "s3",
        state: "pending",
      },
      "launch-44444444444444444444444444444444": {
        item: "default-done",
        step: "s4",
        state: "pending",
      },
    }),
  );

  const defaultRes = spawnSync(
    process.execPath,
    [cli, "plan", "ready", "--file", planPath, "--json"],
    {
      encoding: "utf8",
      env: { ...process.env, AGENT_ORCHESTRATION_ASSETS: join(root, "missing-assets.yaml") },
    },
  );
  assert.equal(defaultRes.status, 0, defaultRes.stderr);
  assert.deepEqual(
    (JSON.parse(defaultRes.stdout) as { reserved: Array<{ item: string }> }).reserved.map(
      (entry) => entry.item,
    ),
    ["astral-row", "custom-done"],
  );

  const customAssets = join(root, "assets-custom.yaml");
  writeFileSync(
    customAssets,
    ["preferences:", "  board:", "    state_prefixes:", "      done: [archived]", ""].join("\n"),
  );
  const customRes = spawnSync(
    process.execPath,
    [cli, "plan", "ready", "--file", planPath, "--json"],
    { encoding: "utf8", env: { ...process.env, AGENT_ORCHESTRATION_ASSETS: customAssets } },
  );
  assert.equal(customRes.status, 0, customRes.stderr);
  assert.deepEqual(
    (JSON.parse(customRes.stdout) as { reserved: Array<{ item: string }> }).reserved.map(
      (entry) => entry.item,
    ),
    ["astral-row", "longs-row", "default-done"],
  );
});
