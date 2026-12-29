import assert from "node:assert/strict";
import { test } from "node:test";

import { conversation, dump, t3Rows } from "../commands/board/listing.ts";
import { readSnapshot } from "./entry.ts";

const AT_00 = "2026-12-29T01:00:00Z";
const page = (threads: unknown[]) => [{ data: {}, listing: { threads }, rows: threads }];

void test("waiting_on: emits only for raw status waiting with explicit non-empty string kind on every task", () => {
  const rows = t3Rows(
    page([
      {
        threadId: "t-mon-only",
        status: "waiting",
        updatedAt: AT_00,
        blockedOnThreadWait: false,
        pendingBackgroundTasks: [
          { kind: "monitor", awaited: true, childThreadId: null },
          { kind: "monitor", awaited: true },
        ],
      },
      {
        threadId: "t-mixed",
        status: "waiting",
        updatedAt: AT_00,
        blockedOnThreadWait: false,
        pendingBackgroundTasks: [
          { kind: "monitor", awaited: true },
          { kind: "subagent", awaited: true, childThreadId: "child-1" },
        ],
      },
      {
        threadId: "t-child-id",
        status: "waiting",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: "monitor", awaited: true, childThreadId: "child-2" }],
      },
      {
        threadId: "t-mon-cmd-subagent",
        status: "waiting",
        updatedAt: AT_00,
        pendingBackgroundTasks: [
          { kind: "monitor", awaited: true },
          { kind: "command", awaited: true },
          { kind: "subagent", awaited: true, childThreadId: "child-3" },
        ],
      },
      {
        threadId: "t-command",
        status: "waiting",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: "command", awaited: true }],
      },
      {
        threadId: "t-mon-and-command",
        status: "waiting",
        updatedAt: AT_00,
        pendingBackgroundTasks: [
          { kind: "monitor", awaited: true },
          { kind: "command", awaited: true },
        ],
      },
      {
        threadId: "t-other-kind",
        status: "waiting",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: "build", awaited: true }],
      },
      {
        threadId: "t-empty-tasks",
        status: "waiting",
        updatedAt: AT_00,
        pendingBackgroundTasks: [],
      },
    ]),
  );

  const byId = new Map(rows.map((r) => [r.id, r]));
  const hasWaitingOn = (id: string) => {
    const entry = byId.get(id);
    assert.ok(entry !== undefined);
    return Object.hasOwn(entry, "waiting_on");
  };

  assert.equal(byId.get("t-mon-only")?.waiting_on, "external");
  assert.equal(byId.get("t-mixed")?.waiting_on, "work");
  assert.equal(byId.get("t-child-id")?.waiting_on, "work");
  assert.equal(byId.get("t-mon-cmd-subagent")?.waiting_on, "work");
  assert.equal(hasWaitingOn("t-command"), false);
  assert.equal(hasWaitingOn("t-mon-and-command"), false);
  assert.equal(hasWaitingOn("t-other-kind"), false);
  assert.equal(hasWaitingOn("t-empty-tasks"), false);
});

void test("waiting_on: raw status must be waiting (omitted for running, idle, blocked, missing)", () => {
  const rows = t3Rows(
    page([
      {
        threadId: "t-raw-running",
        status: "running",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: "monitor", awaited: true }],
      },
      {
        threadId: "t-raw-running-unawaited",
        status: "running",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: "monitor", awaited: false }],
      },
      {
        threadId: "t-raw-idle",
        status: "idle",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: "monitor", awaited: true }],
      },
      {
        threadId: "t-raw-blocked",
        status: "blocked",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: "monitor", awaited: true }],
      },
      {
        threadId: "t-raw-missing",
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

  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const id of [
    "t-raw-running",
    "t-raw-running-unawaited",
    "t-raw-idle",
    "t-raw-blocked",
    "t-raw-missing",
  ]) {
    const entry = byId.get(id);
    assert.ok(entry !== undefined);
    assert.equal(Object.hasOwn(entry, "waiting_on"), false, id);
  }
  assert.equal(byId.get("t-raw-waiting")?.waiting_on, "external");
});

void test("waiting_on: omitted when blockedOnThreadWait is true or any task lacks a non-empty string kind", () => {
  const rows = t3Rows(
    page([
      {
        threadId: "t-blocked-wait-waiting",
        status: "waiting",
        updatedAt: AT_00,
        blockedOnThreadWait: true,
        pendingBackgroundTasks: [{ kind: "monitor", awaited: true }],
      },
      {
        threadId: "t-blocked-wait-idle",
        status: "idle",
        updatedAt: AT_00,
        blockedOnThreadWait: true,
        pendingBackgroundTasks: [{ kind: "monitor", awaited: true }],
      },
      {
        threadId: "t-with-null",
        status: "waiting",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: "monitor", awaited: true }, null],
      },
      {
        threadId: "t-sub-null",
        status: "waiting",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: "subagent", awaited: true, childThreadId: "c1" }, null],
      },
      {
        threadId: "t-sub-untyped",
        status: "waiting",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: "subagent", awaited: true }, { awaited: true }],
      },
      {
        threadId: "t-empty-kind",
        status: "waiting",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: "", awaited: true }],
      },
      {
        threadId: "t-number-kind",
        status: "waiting",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: 42, awaited: true }],
      },
      {
        threadId: "t-null-kind",
        status: "waiting",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: null, awaited: true }],
      },
      {
        threadId: "t-object-kind",
        status: "waiting",
        updatedAt: AT_00,
        pendingBackgroundTasks: [{ kind: {}, awaited: true }],
      },
    ]),
  );

  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const id of [
    "t-blocked-wait-waiting",
    "t-blocked-wait-idle",
    "t-with-null",
    "t-sub-null",
    "t-sub-untyped",
    "t-empty-kind",
    "t-number-kind",
    "t-null-kind",
    "t-object-kind",
  ]) {
    const entry = byId.get(id);
    assert.ok(entry !== undefined);
    assert.equal(Object.hasOwn(entry, "waiting_on"), false, id);
  }
});

void test("waiting_on: legacy and no-kind rows stay byte-identical and validators reject unknown values", () => {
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
  const firstLegacyChild = legacyChild[0];
  assert.ok(firstLegacyChild !== undefined);
  assert.equal(Object.hasOwn(firstLegacyChild, "waiting_on"), false);
  assert.equal(
    dump({ threads: legacyChild }),
    '{"threads": [{"id": "t-legacy-child", "status": "waiting", "last_activity_at": "2026-12-29T01:00:00Z", "last_run_outcome": "unknown", "pending_background_work": true, "harness": "t3"}]}',
  );

  const validRows = [
    {
      id: "t-ext",
      status: "waiting",
      last_run_outcome: "unknown",
      last_activity_at: AT_00,
      waiting_on: "external",
    },
    {
      id: "t-work",
      status: "waiting",
      last_run_outcome: "unknown",
      last_activity_at: AT_00,
      waiting_on: "work",
    },
    {
      id: "t-omit",
      status: "waiting",
      last_run_outcome: "unknown",
      last_activity_at: AT_00,
    },
  ];
  const convOk = conversation(validRows, false, 200);
  assert.equal(convOk.threads.length, 3);
  assert.deepEqual(convOk.notes, []);

  const convBad = conversation(
    [
      {
        id: "t-bad",
        status: "waiting",
        last_run_outcome: "unknown",
        last_activity_at: AT_00,
        waiting_on: "mystery",
      },
    ],
    false,
    200,
  );
  assert.equal(convBad.threads.length, 0);
  assert.equal(convBad.notes.length, 1);

  const snapOk = readSnapshot({ threads: validRows }, 200);
  assert.equal(snapOk.threads.length, 3);
  assert.deepEqual(snapOk.notes, []);

  const snapBad = readSnapshot(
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
  assert.equal(snapBad.threads.length, 0);
  assert.equal(snapBad.notes.length, 1);
});
