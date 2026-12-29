import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { conversation, dump, t3Rows } from "../commands/board/listing.ts";
import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { evaluate, claimKey } from "./evaluate.ts";
import type { ConversationRow, EvaluatorInput, PlanInput } from "./model.ts";
import { indexPlans } from "./plan-index.ts";
import { hasAvailableProvider, tickSettings } from "./settings.ts";
import { readSnapshot } from "./snapshot.ts";

const NOW_15 = "2026-12-29T01:15:00Z";
const NOW_14 = "2026-12-29T01:14:00Z";
const NOW_20 = "2026-12-29T01:20:00Z";
const AT_00 = "2026-12-29T01:00:00Z";
const AT_ACTIVE = "2026-12-29T01:30:00Z";
const NOW_AFTER_ACTIVE = "2026-12-29T01:46:00Z";

function extRow(
  id: string,
  at: string = AT_00,
  waitingOn: "work" | "external" | null = "external",
): ConversationRow {
  return {
    id,
    status: "waiting",
    last_run_outcome: "unknown",
    last_activity_at: at,
    pending_background_work: true,
    ...(waitingOn === null ? {} : { waiting_on: waitingOn }),
  };
}

function baseInput(
  plans: PlanInput[],
  threads: ConversationRow[],
  overrides: Partial<EvaluatorInput> = {},
): EvaluatorInput {
  return {
    now: NOW_15,
    day: "2026-12-29",
    stall: { minutes: 60 },
    plans,
    threads,
    ...overrides,
  };
}

function ownPlan(items: PlanInput["items"], holds: string[] = []): PlanInput {
  return { slug: "lane-a", owner: "owner-a", holds, items };
}

void test("waiting-external: active child (waiting_on: work) emits no notice", () => {
  const plan = ownPlan([
    { id: "I1", state: "in progress", needs: false, threads: ["w1"] },
    { id: "I2", state: "pending", needs: false, threads: [] },
  ]);
  const res = evaluate(
    baseInput([plan], [extRow("owner-a", AT_00, "work"), extRow("w1", AT_00, "work")]),
  );
  assert.equal(res.wake, false);
  assert.deepEqual(res.alerts, []);
});

void test("waiting-external: external wait without kind emits no notice", () => {
  const plan = ownPlan([{ id: "I2", state: "pending", needs: false, threads: [] }]);
  const res = evaluate(baseInput([plan], [extRow("owner-a", AT_00, null)]));
  assert.equal(res.wake, false);
  assert.deepEqual(res.alerts, []);
});

void test("waiting-external: own plan fires at >= 15 min with ready item, not at 14 min", () => {
  const plan = ownPlan([
    { id: "I1", state: "in progress", needs: false, threads: ["w1"] },
    { id: "I2", state: "pending", needs: false, threads: [] },
  ]);
  const threads = [extRow("owner-a"), extRow("w1", AT_00, "work")];
  const early = evaluate(baseInput([plan], threads, { now: NOW_14 }));
  assert.equal(early.wake, false);

  const late = evaluate(baseInput([plan], threads, { now: NOW_15 }));
  assert.equal(late.wake, true);
  assert.equal(late.alerts.length, 1);
  const lateAlert = late.alerts[0];
  assert.ok(lateAlert !== undefined);
  assert.equal(lateAlert.classification, "waiting-external");
  assert.equal(lateAlert.thread, "owner-a");
  assert.equal(lateAlert.plan, "lane-a");
  assert.equal(lateAlert.item, "I2");
  assert.equal(late.decisions.length, 1);
  const lateDecision = late.decisions[0];
  assert.ok(lateDecision !== undefined);
  assert.equal(lateDecision.includes("lane-a/I2"), true);
  assert.equal(lateDecision.includes("owner-a"), true);
});

void test("waiting-external: own plan with 0 ready items (After pending, Needs owner, pause, held) emits no notice", () => {
  const afterPending = ownPlan([
    { id: "I1", state: "in progress", needs: false, threads: [] },
    { id: "I2", state: "pending", needs: false, threads: [], after: ["I1"] },
  ]);
  assert.deepEqual(
    evaluate(baseInput([afterPending], [extRow("owner-a")])).alerts.filter(
      (a) => a.classification === "waiting-external",
    ),
    [],
  );

  const afterMissing = ownPlan([
    { id: "I2", state: "pending", needs: false, threads: [], after: ["NOPE"] },
  ]);
  assert.equal(evaluate(baseInput([afterMissing], [extRow("owner-a")])).wake, false);

  const needsOwner = ownPlan([{ id: "I2", state: "pending", needs: true, threads: [] }]);
  assert.equal(evaluate(baseInput([needsOwner], [extRow("owner-a")])).wake, false);

  const pausedPlan = ownPlan(
    [{ id: "I2", state: "pending", needs: false, threads: [] }],
    ["hold plan lane-a until the owner resumes it"],
  );
  assert.deepEqual(evaluate(baseInput([pausedPlan], [extRow("owner-a")])).alerts, []);

  const heldOnly = ownPlan([{ id: "I2", state: "pending", needs: false, threads: [], held: true }]);
  assert.equal(evaluate(baseInput([heldOnly], [extRow("owner-a")])).wake, false);

  const resumePending = ownPlan(
    [{ id: "I2", state: "pending", needs: false, threads: [] }],
    ["pending resume for lane-a"],
  );
  assert.deepEqual(evaluate(baseInput([resumePending], [extRow("owner-a")])).alerts, []);
});

void test("waiting-external: own plan fires when After is done and another item is ready despite held sibling", () => {
  const plan = ownPlan(
    [
      { id: "I1", state: "done", needs: false, threads: [] },
      { id: "I2", state: "pending", needs: false, threads: [], held: true },
      { id: "I3", state: "pending", needs: false, threads: [], after: ["I1"] },
    ],
    ["hold item lane-a/I2 until the owner resumes it"],
  );
  const res = evaluate(baseInput([plan], [extRow("owner-a")]));
  assert.equal(res.alerts.length, 1);
  assert.equal(res.alerts[0]?.item, "I3");
});

void test("waiting-external: coordinator plan shape uses 20 min for 1 open row and 15 min for 2+ open rows", () => {
  const oneRow: PlanInput = {
    slug: "coord",
    owner: "coord-owner",
    items: [{ id: "L3", state: "in progress", needs: false, threads: ["lane-3"] }],
  };
  assert.equal(evaluate(baseInput([oneRow], [extRow("lane-3")], { now: NOW_15 })).wake, false);
  const at20 = evaluate(baseInput([oneRow], [extRow("lane-3")], { now: NOW_20 }));
  assert.equal(at20.alerts.length, 1);
  const at20Alert = at20.alerts[0];
  assert.ok(at20Alert !== undefined);
  assert.equal(at20Alert.classification, "waiting-external");
  assert.equal(at20Alert.thread, "lane-3");
  assert.equal(at20Alert.owning_thread, "coord-owner");

  const twoRows: PlanInput = {
    slug: "coord",
    owner: "coord-owner",
    items: [
      { id: "L3a", state: "in progress", needs: false, threads: ["lane-3"] },
      { id: "L3b", state: "in progress", needs: false, threads: ["lane-3"] },
    ],
  };
  const at15 = evaluate(baseInput([twoRows], [extRow("lane-3")], { now: NOW_15 }));
  assert.equal(at15.alerts.length, 1);
  assert.equal(at15.alerts[0]?.thread, "lane-3");
  assert.equal(at15.decisions.length, 1);
});

void test("waiting-external: coordinator row suppressed by Needs owner, held, or plan hold", () => {
  const needs: PlanInput = {
    slug: "coord",
    owner: "coord-owner",
    items: [{ id: "L3", state: "in progress", needs: true, threads: ["lane-3"] }],
  };
  assert.equal(evaluate(baseInput([needs], [extRow("lane-3")], { now: NOW_20 })).wake, false);

  const held: PlanInput = {
    slug: "coord",
    owner: "coord-owner",
    items: [{ id: "L3", state: "in progress", needs: false, threads: ["lane-3"], held: true }],
  };
  assert.equal(evaluate(baseInput([held], [extRow("lane-3")], { now: NOW_20 })).wake, false);

  const paused: PlanInput = {
    slug: "coord",
    owner: "coord-owner",
    holds: ["hold plan coord until the owner resumes it"],
    items: [{ id: "L3", state: "in progress", needs: false, threads: ["lane-3"] }],
  };
  assert.deepEqual(evaluate(baseInput([paused], [extRow("lane-3")], { now: NOW_20 })).alerts, []);
});

void test("waiting-external: suppressed when no non-exhausted provider exists", () => {
  const plan = ownPlan([{ id: "I2", state: "pending", needs: false, threads: [] }]);
  const suppressed = evaluate(
    baseInput([plan], [extRow("owner-a")], { hasAvailableProvider: false }),
  );
  assert.equal(suppressed.wake, false);

  const allExhausted = parseYaml(`
providers:
  - id: p1
    status: exhausted
    exhausted_until: 2026-12-29T05:00:00Z
  - id: p2
    status: exhausted
    exhausted_until: 2026-12-29T06:00:00Z
`) as YamlMap;
  assert.equal(hasAvailableProvider(allExhausted, Date.parse(NOW_15)), false);

  const expired = parseYaml(`
providers:
  - id: p1
    status: exhausted
    exhausted_until: 2026-12-29T01:00:00Z
`) as YamlMap;
  assert.equal(hasAvailableProvider(expired, Date.parse(NOW_15)), true);

  const oneOk = parseYaml(`
providers:
  - id: p1
    status: exhausted
    exhausted_until: 2026-12-29T05:00:00Z
  - id: p2
    status: ok
`) as YamlMap;
  assert.equal(hasAvailableProvider(oneOk, Date.parse(NOW_15)), true);

  const none = parseYaml("preferences: {}") as YamlMap;
  assert.equal(hasAvailableProvider(none, Date.parse(NOW_15)), true);

  const avoidAndPpuOnly = parseYaml(`
preferences:
  pay_per_use: never
providers:
  - id: p1
    status: exhausted
    exhausted_until: 2026-12-29T05:00:00Z
  - id: p2
    status: ok
    policy: avoid
  - id: p3
    status: ok
    pay_per_use: true
`) as YamlMap;
  assert.equal(hasAvailableProvider(avoidAndPpuOnly, Date.parse(NOW_15)), false);

  const askBlocksPpu = parseYaml(`
preferences:
  pay_per_use: ask
providers:
  - id: p1
    status: exhausted
    exhausted_until: 2026-12-29T05:00:00Z
  - id: p2
    status: ok
    pay_per_use: true
`) as YamlMap;
  assert.equal(hasAvailableProvider(askBlocksPpu, Date.parse(NOW_15)), false);

  const avoidPlusUsable = parseYaml(`
preferences:
  pay_per_use: never
providers:
  - id: p1
    status: exhausted
    exhausted_until: 2026-12-29T05:00:00Z
  - id: p2
    status: ok
    policy: avoid
  - id: p3
    status: ok
    pay_per_use: true
  - id: p4
    status: low
`) as YamlMap;
  assert.equal(hasAvailableProvider(avoidPlusUsable, Date.parse(NOW_15)), true);

  const avoidGroupOnly = parseYaml(`
providers:
  - id: p1
    status: ok
    groups:
      - name: g1
        status: exhausted
        exhausted_until: 2026-12-29T05:00:00Z
      - name: g2
        status: ok
        policy: avoid
`) as YamlMap;
  assert.equal(hasAvailableProvider(avoidGroupOnly, Date.parse(NOW_15)), false);
});

void test("waiting-external: deduped once per (thread, last_activity_at), re-fires after activity", () => {
  const plan = ownPlan([{ id: "I2", state: "pending", needs: false, threads: [] }]);
  const first = evaluate(baseInput([plan], [extRow("owner-a", AT_00)]));
  const firstAlert = first.alerts[0];
  assert.ok(firstAlert !== undefined);
  const key = claimKey(firstAlert);
  assert.equal(key, '["waiting-external", "owner-a", "2026-12-29T01:00:00Z"]');
  assert.equal(first.days[key], "2026-12-29");

  const second = evaluate(
    baseInput([plan], [extRow("owner-a", AT_00)], { claimed: first.days, now: NOW_20 }),
  );
  assert.equal(second.wake, false);
  assert.deepEqual(second.decisions, []);

  const third = evaluate(
    baseInput([plan], [extRow("owner-a", AT_ACTIVE)], {
      claimed: first.days,
      now: NOW_AFTER_ACTIVE,
    }),
  );
  const thirdAlert = third.alerts[0];
  assert.equal(third.wake, true);
  assert.ok(thirdAlert !== undefined);
  assert.equal(claimKey(thirdAlert), '["waiting-external", "owner-a", "2026-12-29T01:30:00Z"]');
});

void test("waiting-external: external_wait_minutes=0 disables and invalid value falls back to 15", () => {
  const plan = ownPlan([{ id: "I2", state: "pending", needs: false, threads: [] }]);
  assert.equal(
    evaluate(baseInput([plan], [extRow("owner-a")], { externalWaitMinutes: 0 })).wake,
    false,
  );
  const disabled = tickSettings(
    parseYaml("preferences:\n  supervision:\n    external_wait_minutes: 0") as YamlMap,
  );
  assert.equal(disabled.externalWaitMinutes, 0);
  assert.deepEqual(disabled.notes, []);

  const invalid = tickSettings(
    parseYaml("preferences:\n  supervision:\n    external_wait_minutes: -5") as YamlMap,
  );
  assert.equal(invalid.externalWaitMinutes, 15);
  assert.equal(invalid.notes.length, 1);
  assert.equal(invalid.notes[0]?.includes("supervision.external_wait_minutes"), true);
});

void test("waiting-external: clock moving backwards emits no notice", () => {
  const plan = ownPlan([{ id: "I2", state: "pending", needs: false, threads: [] }]);
  const res = evaluate(baseInput([plan], [extRow("owner-a", AT_ACTIVE)], { now: NOW_15 }));
  assert.equal(res.wake, false);
});

void test("listing.ts T3 adapter: waiting_on parity and real t3_thread_list shapes", () => {
  const page = (threads: unknown[]) => [{ data: {}, listing: { threads }, rows: threads }];
  const legacy = t3Rows(
    page([
      {
        threadId: "t-legacy",
        status: "running",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ awaited: true }],
      },
    ]),
  );
  const firstLegacy = legacy[0];
  assert.ok(firstLegacy !== undefined);
  assert.equal(Object.hasOwn(firstLegacy, "waiting_on"), false);
  assert.equal(
    dump({ threads: legacy }),
    '{"threads": [{"id": "t-legacy", "status": "waiting", "last_activity_at": "2026-12-29T01:00:00Z", "last_run_outcome": "unknown", "pending_background_work": true, "harness": "t3"}]}',
  );

  const mixed = t3Rows(
    page([
      {
        threadId: "t-mon-only",
        status: "idle",
        updatedAt: AT_00,
        blockedOnThreadWait: false,
        pendingBackgroundTasks: [
          { kind: "monitor", awaited: true, childThreadId: null },
          { kind: "monitor", awaited: true },
        ],
      },
      {
        threadId: "t-mixed",
        status: "idle",
        updatedAt: AT_00,
        blockedOnThreadWait: false,
        pendingBackgroundTasks: [
          { kind: "monitor", awaited: true },
          { kind: "subagent", awaited: true, childThreadId: "child-1" },
        ],
      },
      {
        threadId: "t-child-id",
        status: "idle",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: "monitor", awaited: true, childThreadId: "child-2" }],
      },
      {
        threadId: "t-with-null",
        status: "idle",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: "monitor", awaited: true }, null],
      },
      {
        threadId: "t-command",
        status: "idle",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: "command", awaited: true }],
      },
      {
        threadId: "t-mon-and-command",
        status: "idle",
        updatedAt: AT_00,
        pendingBackgroundTasks: [
          { kind: "monitor", awaited: true },
          { kind: "command", awaited: true },
        ],
      },
      {
        threadId: "t-mon-cmd-subagent",
        status: "idle",
        updatedAt: AT_00,
        pendingBackgroundTasks: [
          { kind: "monitor", awaited: true },
          { kind: "command", awaited: true },
          { kind: "subagent", awaited: true, childThreadId: "child-3" },
        ],
      },
      {
        threadId: "t-other-kind",
        status: "idle",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: "build", awaited: true }],
      },
      {
        threadId: "t-empty",
        status: "idle",
        updatedAt: AT_00,
        pendingBackgroundTasks: [],
      },
      {
        threadId: "t-blocked-wait",
        status: "idle",
        updatedAt: AT_00,
        blockedOnThreadWait: true,
        pendingBackgroundTasks: [{ kind: "monitor", awaited: true }],
      },
      {
        threadId: "t-running",
        status: "running",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: "monitor", awaited: false }],
      },
    ]),
  );

  const byId = new Map(mixed.map((r) => [r.id, r]));
  const hasWaitingOn = (id: string) => {
    const entry = byId.get(id);
    assert.ok(entry !== undefined);
    return Object.hasOwn(entry, "waiting_on");
  };
  assert.equal(byId.get("t-mon-only")?.waiting_on, "external");
  assert.equal(byId.get("t-mixed")?.waiting_on, "work");
  assert.equal(byId.get("t-child-id")?.waiting_on, "work");
  assert.equal(hasWaitingOn("t-with-null"), false);
  assert.equal(hasWaitingOn("t-command"), false);
  assert.equal(hasWaitingOn("t-mon-and-command"), false);
  assert.equal(byId.get("t-mon-cmd-subagent")?.waiting_on, "work");
  assert.equal(hasWaitingOn("t-other-kind"), false);
  assert.equal(hasWaitingOn("t-empty"), false);
  assert.equal(hasWaitingOn("t-blocked-wait"), false);
  assert.equal(hasWaitingOn("t-running"), false);

  const validated = conversation(mixed, false, 200);
  assert.equal(validated.threads.length, 11);
  assert.deepEqual(validated.notes, []);

  const badSnap = readSnapshot(
    {
      threads: [
        {
          id: "t-bad",
          status: "waiting",
          last_run_outcome: "unknown",
          last_activity_at: AT_00,
          waiting_on: "mystery",
        },
      ],
    },
    200,
  );
  assert.equal(badSnap.threads.length, 0);
  assert.equal(badSnap.notes.length, 1);
});

void test("waiting-external: stale version-1 plan index is rebuilt so After dependencies are not dropped", () => {
  const dir = mkdtempSync(join(tmpdir(), "waiting-ext-index-"));
  try {
    writeFileSync(
      join(dir, "lane-a.md"),
      [
        "# lane-a",
        "",
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        "### Items",
        "| ID | Item | State | Needs owner | After | Threads |",
        "| --- | --- | --- | --- | --- | --- |",
        "| I1 | first | in progress | no | | w1 |",
        "| I2 | second | pending | no | I1 | |",
        "",
      ].join("\n"),
    );
    const seed = indexPlans(dir, { maxChars: 200, home: dir });
    assert.equal(seed.plans[0]?.items[1]?.after?.[0], "I1");
    // Simulate a legacy v1 index whose cached entry lacks `after`.
    const v1 = {
      v: 1,
      written_at: "2026-12-29T01:00:00Z",
      for: { max_chars: 200, home: dir },
      entries: {
        "lane-a.md": {
          stamp: "0:0:0:0:0",
          hash: "0".repeat(64),
          kind: "plan",
          plan: {
            slug: "lane-a",
            owner: "owner-a",
            holds: [],
            repo: null,
            items: [
              {
                id: "I1",
                state: "in progress",
                needs: false,
                threads: ["w1"],
                thread_harnesses: {},
                held: false,
              },
              {
                id: "I2",
                state: "pending",
                needs: false,
                threads: [],
                thread_harnesses: {},
                held: false,
              },
            ],
          },
        },
      },
    };
    writeFileSync(join(dir, ".supervision.index.json"), JSON.stringify(v1) + "\n");
    const rebuilt = indexPlans(dir, { maxChars: 200, home: dir });
    assert.ok(rebuilt.notes.some((n) => n.includes("it has another version")));
    assert.deepEqual(rebuilt.plans[0]?.items[1]?.after, ["I1"]);
    const evalRes = evaluate(
      baseInput(rebuilt.plans, [extRow("owner-a"), extRow("w1", AT_00, "work")]),
    );
    assert.deepEqual(
      evalRes.alerts.filter((a) => a.classification === "waiting-external"),
      [],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
