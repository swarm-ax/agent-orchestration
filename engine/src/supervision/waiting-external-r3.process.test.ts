import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  evaluate,
  indexPlans,
  runFleetTick,
  type ConversationRow,
  type PlanInput,
} from "./entry.ts";

const AT_00 = "2026-12-29T01:00:00Z";
const NOW_15 = "2026-12-29T01:15:00Z";
const NOW_20 = "2026-12-29T01:20:00Z";
const ORCH_PY = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");

function extRow(id: string, at: string = AT_00): ConversationRow {
  return {
    id,
    status: "waiting",
    last_run_outcome: "unknown",
    last_activity_at: at,
    pending_background_work: true,
    waiting_on: "external",
  };
}

void test("r3 #1: empty After entries match orch.py item ready (B,, ,B, B,,C, B, C, whitespace)", () => {
  const cases: [string, boolean][] = [
    ["B,", false],
    [",B", false],
    ["B,,C", false],
    ["B, C", true],
    ["   ", true],
  ];
  for (const [afterCell, expectReady] of cases) {
    const dir = mkdtempSync(join(tmpdir(), "we-r3-after-"));
    try {
      writeFileSync(
        join(dir, "own.md"),
        [
          "# own",
          "",
          "## Current state",
          "",
          "- Owner thread: owner-a",
          "",
          "### Items",
          "| ID | Item | State | Needs owner | After | Threads |",
          "| --- | --- | --- | --- | --- | --- |",
          `| A | target | pending | no | ${afterCell} | |`,
          "| B | dep b | merged | no | | |",
          "| C | dep c | merged | no | | |",
          "",
        ].join("\n"),
      );
      const py = spawnSync(
        "python3",
        ["-I", ORCH_PY, "item", "ready", "own.md", "--plans-dir", dir, "--json"],
        { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: dir, _AO_HANDED_OFF: "1" } },
      );
      assert.equal(py.status, 0, py.stderr);
      const pyReady = (JSON.parse(py.stdout) as { data: { ready: unknown[] } }).data.ready;
      assert.equal(pyReady.length > 0, expectReady, `orch.py for ${JSON.stringify(afterCell)}`);

      const indexed = indexPlans(dir, { maxChars: 200, home: dir });
      const res = evaluate({
        now: NOW_15,
        day: "2026-12-29",
        stall: { minutes: 60 },
        plans: indexed.plans,
        threads: [extRow("owner-a")],
        hasAvailableProvider: true,
      });
      assert.equal(res.alerts.length > 0, expectReady, `TS for ${JSON.stringify(afterCell)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

void test("r3 #2: resume labels (PR #42, PR 42, pull #42, #42, issue #42) match linked ref number only", () => {
  const mkEval = (prIssue: string, ref: string) => {
    const plan: PlanInput = {
      slug: "own",
      owner: "owner-a",
      repo: "o/r",
      items: [{ id: "I1", state: "pending", needs: false, threads: [], prIssue }],
    };
    return evaluate({
      now: NOW_15,
      day: "2026-12-29",
      stall: { minutes: 60 },
      plans: [plan],
      threads: [extRow("owner-a")],
      hasAvailableProvider: true,
      resumeRefs: new Set([ref]),
    }).alerts;
  };
  for (const label of ["PR #42", "PR 42", "pull #42", "#42", "issue #42"]) {
    assert.deepEqual(mkEval("https://github.com/o/r/pull/42", label), [], `should match ${label}`);
  }
  assert.deepEqual(mkEval("https://github.com/o/r/issues/42", "issue #42"), []);
  assert.equal(mkEval("https://github.com/o/r/pull/42", "PR #4").length, 1);
  assert.equal(mkEval("https://github.com/o/r/pull/42", "#4").length, 1);
  assert.equal(
    mkEval("https://github.com/o/r/pull/42", "https://forge.example/o/r/pull/42").length,
    1,
  );
  // Real plain followup refs stay exact matches.
  const plainPlan: PlanInput = {
    slug: "worker-1",
    owner: "owner-a",
    items: [{ id: "task-old", state: "pending", needs: false, threads: [] }],
  };
  assert.deepEqual(
    evaluate({
      now: NOW_15,
      day: "2026-12-29",
      stall: { minutes: 60 },
      plans: [plainPlan],
      threads: [extRow("owner-a")],
      hasAvailableProvider: true,
      resumeRefs: new Set(["task-old"]),
    }).alerts,
    [],
  );
});

void test("r3 #3: own-plan precedence is global across fleet dirs in both directory orders", () => {
  const runScenario = (ownReady: boolean, coordFirst: boolean) => {
    const root = mkdtempSync(join(tmpdir(), "we-r3-fleet-"));
    try {
      const dirCoord = join(root, "coord-dir");
      const dirOwn = join(root, "own-dir");
      mkdirSync(dirCoord, { recursive: true });
      mkdirSync(dirOwn, { recursive: true });
      writeFileSync(
        join(dirCoord, "coord.md"),
        [
          "# coord",
          "",
          "## Current state",
          "",
          "- Owner thread: coord-owner",
          "",
          "### Items",
          "| ID | Item | State | Needs owner | Threads |",
          "| --- | --- | --- | --- | --- |",
          "| L1 | lane work | in progress | no | lane |",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(dirOwn, "lane.md"),
        [
          "# lane",
          "",
          "## Current state",
          "",
          "- Owner thread: lane",
          "",
          "### Items",
          "| ID | Item | State | Needs owner | Threads |",
          "| --- | --- | --- | --- | --- |",
          ownReady ? "| I1 | ready | pending | no | |" : "| I1 | blocked | blocked | no | |",
          "",
        ].join("\n"),
      );
      for (const d of [dirCoord, dirOwn]) {
        writeFileSync(
          join(d, ".conversations.snapshot.json"),
          JSON.stringify({ threads: [extRow("lane", AT_00)] }),
        );
      }
      const dirs = coordFirst ? [dirCoord, dirOwn] : [dirOwn, dirCoord];
      const assets = join(root, "assets.yaml");
      writeFileSync(
        assets,
        [
          "providers:",
          "  - id: p1",
          "    status: ok",
          "preferences:",
          "  tick:",
          "    sources: local",
          "  fleet:",
          "    supervisor: on",
          "    supervisor_plans_dirs:",
          ...dirs.map((d) => `      - ${d}`),
          "",
        ].join("\n"),
      );
      return runFleetTick({ assets, env: { HOME: root }, home: root, now: NOW_20 }, "supervise");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  for (const coordFirst of [true, false]) {
    const blocked = runScenario(false, coordFirst);
    assert.equal(blocked.status, "fleet");
    assert.equal(blocked.envelopes.length, 0, `blocked coordFirst=${coordFirst}`);

    const ready = runScenario(true, coordFirst);
    assert.equal(ready.status, "fleet");
    assert.equal(ready.envelopes.length, 1, `ready coordFirst=${coordFirst}`);
    assert.equal(ready.envelopes[0]?.recipient, "lane", `recipient coordFirst=${coordFirst}`);
  }
});
