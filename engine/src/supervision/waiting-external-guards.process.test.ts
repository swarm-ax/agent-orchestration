import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { dump, t3Rows } from "../commands/board/listing.ts";
import { parseYaml, type YamlMap } from "../core/yaml.ts";
import {
  evaluate,
  indexPlans,
  runFleetTick,
  type ConversationRow,
  type PlanInput,
} from "./entry.ts";
import { hasAvailableProvider, pendingResumeRefs } from "./settings.ts";

const AT_2330 = "2026-12-28T23:30:00Z";
const NOW_2350 = "2026-12-28T23:50:00Z";
const NOW_0000 = "2026-12-29T00:00:00Z";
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

void test("finding 1: listing.ts omits waiting_on unless EVERY task has an explicit kind", () => {
  const page = (threads: unknown[]) => [{ data: {}, listing: { threads }, rows: threads }];
  const legacyChild = t3Rows(
    page([
      {
        threadId: "t-legacy-child",
        status: "running",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ awaited: true, childThreadId: "child-1" }],
      },
    ]),
  );
  const legacyRow = legacyChild[0];
  assert.ok(legacyRow !== undefined);
  assert.equal(Object.hasOwn(legacyRow, "waiting_on"), false);
  assert.equal(
    dump({ threads: legacyChild }),
    '{"threads": [{"id": "t-legacy-child", "status": "waiting", "last_activity_at": "2026-12-29T01:00:00Z", "last_run_outcome": "unknown", "pending_background_work": true, "harness": "t3"}]}',
  );

  const subagentAndNull = t3Rows(
    page([
      {
        threadId: "t-sub-null",
        status: "waiting",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: "subagent", awaited: true, childThreadId: "c1" }, null],
      },
    ]),
  );
  const subNullRow = subagentAndNull[0];
  assert.ok(subNullRow !== undefined);
  assert.equal(Object.hasOwn(subNullRow, "waiting_on"), false);

  const subagentAndUntyped = t3Rows(
    page([
      {
        threadId: "t-sub-untyped",
        status: "waiting",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: "subagent", awaited: true }, { awaited: true }],
      },
    ]),
  );
  const subUntypedRow = subagentAndUntyped[0];
  assert.ok(subUntypedRow !== undefined);
  assert.equal(Object.hasOwn(subUntypedRow, "waiting_on"), false);

  // Finding 2: raw status "running" or "idle" with awaited monitor omits waiting_on.
  const rawRunning = t3Rows(
    page([
      {
        threadId: "t-raw-running",
        status: "running",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: "monitor", awaited: true }],
      },
      {
        threadId: "t-raw-idle",
        status: "idle",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: "monitor", awaited: true }],
      },
      {
        threadId: "t-raw-waiting",
        status: "waiting",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: "monitor", awaited: true }],
      },
    ]),
  );
  const byId = new Map(rawRunning.map((r) => [r.id, r]));
  const rr = byId.get("t-raw-running");
  const ri = byId.get("t-raw-idle");
  const rw = byId.get("t-raw-waiting");
  assert.ok(rr !== undefined && ri !== undefined && rw !== undefined);
  assert.equal(Object.hasOwn(rr, "waiting_on"), false);
  assert.equal(Object.hasOwn(ri, "waiting_on"), false);
  assert.equal(rw.waiting_on, "external");
});

void test("finding 3: chained After dependency through merged item matches orch.py item ready", () => {
  const dir = mkdtempSync(join(tmpdir(), "we-ready-"));
  try {
    const planPath = join(dir, "chain.md");
    writeFileSync(
      planPath,
      [
        "# chain",
        "",
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        "### Items",
        "| ID | Item | State | Needs owner | After | Threads |",
        "| --- | --- | --- | --- | --- | --- |",
        "| A | downstream | pending | no | B | |",
        "| B | merged middle | merged | no | C | |",
        "| C | blocked root | blocked | no | | |",
        "",
      ].join("\n"),
    );
    const py = spawnSync(
      "python3",
      ["-I", ORCH_PY, "item", "ready", "chain.md", "--plans-dir", dir, "--json"],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", HOME: dir, _AO_HANDED_OFF: "1" },
      },
    );
    assert.equal(py.status, 0, py.stderr);
    const pyReady = (JSON.parse(py.stdout) as { data: { ready: unknown[] } }).data.ready;
    assert.deepEqual(pyReady, []);

    const indexed = indexPlans(dir, { maxChars: 200, home: dir });
    const res = evaluate({
      now: NOW_15,
      day: "2026-12-29",
      stall: { minutes: 60 },
      plans: indexed.plans,
      threads: [extRow("owner-a")],
      hasAvailableProvider: true,
    });
    assert.deepEqual(
      res.alerts.filter((a) => a.classification === "waiting-external"),
      [],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("finding 4: dedup persists across midnight for same (thread, last_activity_at)", () => {
  const plan: PlanInput = {
    slug: "lane-a",
    owner: "owner-a",
    items: [{ id: "I2", state: "pending", needs: false, threads: [] }],
  };
  const first = evaluate({
    now: NOW_2350,
    day: "2026-12-28",
    stall: { minutes: 60 },
    plans: [plan],
    threads: [extRow("owner-a", AT_2330)],
    hasAvailableProvider: true,
  });
  assert.equal(first.alerts.length, 1);

  const afterMidnight = evaluate({
    now: NOW_0000,
    day: "2026-12-29",
    stall: { minutes: 60 },
    plans: [plan],
    threads: [extRow("owner-a", AT_2330)],
    claimed: first.days,
    hasAvailableProvider: true,
  });
  assert.equal(afterMidnight.wake, false);
  assert.deepEqual(afterMidnight.selected, []);
  assert.deepEqual(afterMidnight.decisions, []);
  assert.ok(
    Object.keys(afterMidnight.days).some((k) => k.startsWith('[null, "waiting-external",')),
  );
});

void test("round1 #1: Owner thread literally named waiting-external still re-alerts failed worker across midnight", () => {
  const plan: PlanInput = {
    slug: "p1",
    owner: "waiting-external",
    items: [{ id: "I1", state: "in progress", needs: false, threads: ["lane"] }],
  };
  const failed: ConversationRow = {
    id: "lane",
    status: "idle",
    last_run_outcome: "failed",
    last_activity_at: AT_2330,
  };
  const day1 = evaluate({
    now: "2026-12-28T23:59:00Z",
    day: "2026-12-28",
    stall: { minutes: 60 },
    plans: [plan],
    threads: [failed],
  });
  assert.equal(day1.selected.length, 1);

  const day2 = evaluate({
    now: "2026-12-29T00:01:00Z",
    day: "2026-12-29",
    stall: { minutes: 60 },
    plans: [plan],
    threads: [failed],
    claimed: day1.days,
  });
  assert.equal(day2.selected.length, 1);
  assert.equal(day2.selected[0]?.assignments[0]?.classification, "failed");
});

void test("round1 #3: item reserved via dispatch receipt is not ready (matches orch.py item ready)", () => {
  const dir = mkdtempSync(join(tmpdir(), "we-reserved-"));
  try {
    const planPath = join(dir, "own.md");
    writeFileSync(
      planPath,
      [
        "# own",
        "",
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        "### Items",
        "| ID | Item | State | Needs owner | Threads |",
        "| --- | --- | --- | --- | --- |",
        "| A | reserved task | pending | no | |",
        "",
      ].join("\n"),
    );
    const key = "launch-" + "a".repeat(32);
    writeFileSync(
      planPath + ".dispatch.json",
      JSON.stringify({ [key]: { item: "A", step: "implementation", state: "pending" } }) + "\n",
    );
    const py = spawnSync(
      "python3",
      ["-I", ORCH_PY, "item", "ready", "own.md", "--plans-dir", dir, "--json"],
      { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: dir, _AO_HANDED_OFF: "1" } },
    );
    assert.equal(py.status, 0, py.stderr);
    const pyReady = (JSON.parse(py.stdout) as { data: { ready: unknown[] } }).data.ready;
    assert.deepEqual(pyReady, []);

    const indexed = indexPlans(dir, { maxChars: 200, home: dir });
    const res = evaluate({
      now: NOW_15,
      day: "2026-12-29",
      stall: { minutes: 60 },
      plans: indexed.plans,
      threads: [extRow("owner-a")],
      hasAvailableProvider: true,
    });
    assert.deepEqual(
      res.alerts.filter((a) => a.classification === "waiting-external"),
      [],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("round1 #4 & #5: own-plan ready item resume match uses exact canonical refs", () => {
  const plan: PlanInput = {
    slug: "own",
    owner: "owner-a",
    repo: "o/r",
    items: [
      {
        id: "I1",
        state: "pending",
        needs: false,
        threads: [],
        prIssue: "https://github.com/o/r/pull/42",
      },
    ],
  };
  const suppressByUrl = evaluate({
    now: NOW_15,
    day: "2026-12-29",
    stall: { minutes: 60 },
    plans: [plan],
    threads: [extRow("owner-a")],
    hasAvailableProvider: true,
    resumeRefs: new Set(["https://github.com/o/r/pull/42/"]),
  });
  assert.deepEqual(suppressByUrl.alerts, []);

  const suppressByShort = evaluate({
    now: NOW_15,
    day: "2026-12-29",
    stall: { minutes: 60 },
    plans: [plan],
    threads: [extRow("owner-a")],
    hasAvailableProvider: true,
    resumeRefs: new Set(["o/r#42"]),
  });
  assert.deepEqual(suppressByShort.alerts, []);

  const plan420: PlanInput = {
    slug: "own",
    owner: "owner-a",
    repo: "o/r",
    items: [
      {
        id: "I1",
        state: "pending",
        needs: false,
        threads: [],
        prIssue: "https://github.com/o/r/pull/420",
      },
    ],
  };
  const noPrefixSuppress = evaluate({
    now: NOW_15,
    day: "2026-12-29",
    stall: { minutes: 60 },
    plans: [plan420],
    threads: [extRow("owner-a")],
    hasAvailableProvider: true,
    resumeRefs: new Set(["https://github.com/o/r/pull/42", "https://github.com/o/r/pull/4"]),
  });
  assert.equal(noPrefixSuppress.alerts.length, 1);
});

void test("round1 #6: ownerless plan sorting first does not steal coordinator's waiting-external notice", () => {
  const ownerless: PlanInput = {
    slug: "aaa-ownerless",
    owner: null,
    items: [{ id: "L1", state: "in progress", needs: false, threads: ["lane-1"] }],
  };
  const owned: PlanInput = {
    slug: "zzz-owned",
    owner: "coord-1",
    items: [{ id: "L1", state: "in progress", needs: false, threads: ["lane-1"] }],
  };
  for (const order of [
    [ownerless, owned],
    [owned, ownerless],
  ]) {
    const res = evaluate({
      now: NOW_20,
      day: "2026-12-29",
      stall: { minutes: 60 },
      plans: order,
      threads: [extRow("lane-1")],
      hasAvailableProvider: true,
    });
    assert.equal(res.alerts.length, 1);
    assert.equal(res.alerts[0]?.owning_thread, "coord-1");
    assert.equal(res.selected.length, 1);
    assert.equal(res.selected[0]?.owner, "coord-1");
  }
});

void test("finding 5: pending followups[].kind: resume in assets.yaml suppresses notice", () => {
  const assets = parseYaml(`
providers:
  - id: p1
    status: ok
followups:
  - kind: resume
    ref: "https://github.com/o/r/pull/42"
  - kind: other
    ref: "ignored"
`) as YamlMap;
  const refs = pendingResumeRefs(assets);
  assert.deepEqual([...refs], ["https://github.com/o/r/pull/42"]);

  const coord: PlanInput = {
    slug: "coord",
    owner: "coord-owner",
    items: [
      {
        id: "L3",
        state: "in progress",
        needs: false,
        threads: ["lane-3"],
        prIssue: "https://github.com/o/r/pull/42",
      },
    ],
  };
  const res = evaluate({
    now: NOW_20,
    day: "2026-12-29",
    stall: { minutes: 60 },
    plans: [coord],
    threads: [extRow("lane-3")],
    hasAvailableProvider: true,
    resumeRefs: refs,
  });
  assert.deepEqual(
    res.alerts.filter((a) => a.classification === "waiting-external"),
    [],
  );
});

void test("finding 6: empty providers list or missing availability suppresses notice", () => {
  assert.equal(
    hasAvailableProvider(parseYaml("providers: []") as YamlMap, Date.parse(NOW_15)),
    false,
  );
  assert.equal(
    hasAvailableProvider(parseYaml("preferences: {}") as YamlMap, Date.parse(NOW_15)),
    false,
  );

  const plan: PlanInput = {
    slug: "lane-a",
    owner: "owner-a",
    items: [{ id: "I2", state: "pending", needs: false, threads: [] }],
  };
  const res = evaluate({
    now: NOW_15,
    day: "2026-12-29",
    stall: { minutes: 60 },
    plans: [plan],
    threads: [extRow("owner-a")],
  });
  assert.deepEqual(res.alerts, []);
});

void test("finding 7: pausing a sibling item named 'resume' does not pause the whole plan", () => {
  const dir = mkdtempSync(join(tmpdir(), "we-hold-"));
  try {
    writeFileSync(
      join(dir, "lane.md"),
      [
        "# lane",
        "",
        "## Current state",
        "",
        "- Owner thread: owner-a",
        '<!-- orch:paused {"item resume": "waiting on external"} -->',
        "",
        "### Items",
        "| ID | Item | State | Needs owner | Threads |",
        "| --- | --- | --- | --- | --- |",
        "| resume | sibling row | pending | no | |",
        "| I2 | ready sibling | pending | no | |",
        "",
      ].join("\n"),
    );
    const indexed = indexPlans(dir, { maxChars: 200, home: dir });
    assert.equal(indexed.plans[0]?.planHeld, false);
    const res = evaluate({
      now: NOW_15,
      day: "2026-12-29",
      stall: { minutes: 60 },
      plans: indexed.plans,
      threads: [extRow("owner-a")],
      hasAvailableProvider: true,
    });
    assert.equal(res.alerts.length, 1);
    assert.equal(res.alerts[0]?.item, "I2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("round1 #7: fleet supervise emits only one envelope per id across two dirs", () => {
  const root = mkdtempSync(join(tmpdir(), "we-fleet-dedup-"));
  try {
    const dirA = join(root, "dir-a");
    const dirB = join(root, "dir-b");
    const assets = join(root, "assets.yaml");
    for (const d of [dirA, dirB]) {
      spawnSync("mkdir", ["-p", d]);
      writeFileSync(
        join(d, "coord.md"),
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
          "| L1 | lane | in progress | no | lane-1 |",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(d, ".conversations.snapshot.json"),
        JSON.stringify({ threads: [extRow("lane-1", AT_00)] }),
      );
    }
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
        `      - ${dirA}`,
        `      - ${dirB}`,
        "",
      ].join("\n"),
    );
    const out = runFleetTick({ assets, env: { HOME: root }, home: root, now: NOW_20 }, "supervise");
    assert.equal(out.status, "fleet");
    assert.equal(out.envelopes.length, 1);
    assert.equal(out.envelopes[0]?.recipient, "coord-owner");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
