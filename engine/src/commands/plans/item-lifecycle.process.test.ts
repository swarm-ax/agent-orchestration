import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { gateDigest, gateLabel } from "../ledger/gate-rows.ts";
import { transition } from "./completion-receipts.ts";
import { runPlansItem } from "./entry.ts";
import {
  build,
  envOf,
  NOW,
  oracleRun,
  plan,
  row,
  runCases,
  type Case,
} from "./item-harness.process.test.ts";

const active = row("a", "First", "in progress");
const ownedPlan = { "p.md": plan([active], ["Owner thread: t-owner"]) };
const basePlan = { "p.md": plan([active]) };
const launchKey = "launch-" + "1".repeat(32);
const launchUnsettled = { [launchKey]: { item: "a", step: "review", state: "in progress" } };
const BOUND_HEAD =
  "| ID | Item | State | PR / issue | Needs owner | Threads | Thread harnesses | Note | After | Updated |";
const BOUND_SEP = "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |";
const boundRow = `| a | First | in progress | #1 | no | t-2 | {"t-2": "t3"} |  |  |  |`;
const doneBoundRow = `| a | First | done | #1 | no | t-2 | {"t-2": "t3"} |  |  |  |`;
const nextRow = `| b | Second | pending | #2 | no |  |  |  | a |  |`;
const boundPlan = (rows: string[]) => plan(rows, ["Owner thread: t-owner"], BOUND_HEAD, BOUND_SEP);
const launchBound = {
  [launchKey]: {
    item: "a",
    step: "review",
    state: "in progress",
    thread: "t-2",
    harness: "t3",
    run: "run-1",
  },
};
const replayEvent = {
  item: "a",
  worker: "t-2",
  harness: "t3",
  run_id: "run-1",
  kind: "milestone",
  event_id: "ev-replay",
  note: "still working",
};
const replayKey = transition("milestone", "a", "t-2", "t3", "run-1", "ev-replay");
const conflictEvent = {
  item: "a",
  worker: "t-2",
  harness: "t3",
  run_id: "run-1",
  kind: "milestone",
  event_id: "ev-conflict",
  note: "new note",
};
const conflictKey = transition("milestone", "a", "t-2", "t3", "run-1", "ev-conflict");
const emptySnap = JSON.stringify({
  repo: "orchard",
  owner_thread: "t-1",
  threads: [{ id: "t-1", ref: "a", state: "running", role: "orchestrator" }],
});
const terminalEvent = JSON.stringify({
  item: "a",
  worker: "t-2",
  harness: "t3",
  run_id: "run-1",
  kind: "terminal",
  state: "done",
});

await runCases([
  {
    name: "lifecycle empty snapshot",
    args: ["lifecycle", "p.md", "--snapshot", "s.json", ...NOW],
    files: { ...basePlan, "s.json": emptySnap },
  },
  {
    name: "lifecycle closed plan",
    args: ["lifecycle", "p.md", "--snapshot", "s.json", ...NOW],
    files: {
      "p.md": plan([active]).replace("# Plan", "# Plan\n\nStatus: closed"),
      "s.json": emptySnap,
    },
  },
  {
    name: "lifecycle unmatched event",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: { ...basePlan, "e.json": terminalEvent },
  },
  {
    name: "lifecycle missing item",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      ...basePlan,
      "e.json": JSON.stringify({
        item: "missing",
        worker: "t-2",
        harness: "t3",
        run_id: "run-1",
        kind: "terminal",
        state: "done",
      }),
    },
  },
  {
    name: "lifecycle bad event schema",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: { ...basePlan, "e.json": JSON.stringify({ item: "a" }) },
  },
  {
    name: "lifecycle bad event state",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      ...basePlan,
      "e.json": JSON.stringify({
        item: "a",
        worker: "t-2",
        harness: "t3",
        run_id: "run-1",
        kind: "terminal",
        state: "imaginary",
      }),
    },
  },
  {
    name: "lifecycle rejects invalid codex session id",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      ...basePlan,
      "e.json": JSON.stringify({
        item: "a",
        worker: "t-2",
        harness: "codex",
        run_id: "run-1",
        kind: "terminal",
        state: "done",
      }),
    },
  },
  {
    name: "lifecycle accepts canonical codex uuid shape",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      ...basePlan,
      "e.json": JSON.stringify({
        item: "a",
        worker: "123e4567-e89b-12d3-a456-426614174000",
        harness: "codex",
        run_id: "run-1",
        kind: "terminal",
        state: "done",
      }),
    },
  },
  {
    name: "lifecycle defer stdin",
    args: ["lifecycle", "p.md", "--event-file", "-", ...NOW],
    files: basePlan,
    defers: true,
  },
  {
    name: "lifecycle defer unreadable file",
    args: ["lifecycle", "p.md", "--snapshot", "missing.json", ...NOW],
    files: basePlan,
    defers: true,
  },
  {
    name: "lifecycle defer unsupported flag",
    args: ["lifecycle", "p.md", "--snapshot", "s.json", "--json", ...NOW],
    files: { ...basePlan, "s.json": emptySnap },
    defers: true,
  },
  {
    name: "lifecycle applies matched unsettled request milestone",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      ...ownedPlan,
      "p.md.dispatch.json": JSON.stringify(launchUnsettled),
      "e.json": JSON.stringify({
        item: "a",
        worker: "t-2",
        harness: "t3",
        run_id: "run-1",
        kind: "milestone",
        event_id: "ev-1",
        request_id: launchKey,
        note: "progress",
      }),
    },
  },
  {
    name: "lifecycle applies milestone changing state and owner",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": boundPlan([boundRow]),
      "p.md.dispatch.json": JSON.stringify(launchBound),
      "e.json": JSON.stringify({
        item: "a",
        worker: "t-2",
        harness: "t3",
        run_id: "run-1",
        kind: "milestone",
        event_id: "ev-state",
        state: "blocked",
        owner: "yes: approve?",
      }),
    },
  },
  {
    name: "lifecycle applies milestone with unchanged state reports silent",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": boundPlan([boundRow]),
      "p.md.dispatch.json": JSON.stringify(launchBound),
      "e.json": JSON.stringify({
        item: "a",
        worker: "t-2",
        harness: "t3",
        run_id: "run-1",
        kind: "milestone",
        event_id: "ev-note",
        note: "still working",
      }),
    },
  },
  {
    name: "lifecycle refuses milestone state change on done item",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": boundPlan([doneBoundRow]),
      "p.md.dispatch.json": JSON.stringify(launchBound),
      "e.json": JSON.stringify({
        item: "a",
        worker: "t-2",
        harness: "t3",
        run_id: "run-1",
        kind: "milestone",
        event_id: "ev-reopen",
        state: "in progress",
      }),
    },
  },
  {
    name: "lifecycle applies terminal event and advances successor",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": boundPlan([boundRow, nextRow]),
      "p.md.dispatch.json": JSON.stringify({
        ...launchBound,
        ["launch-" + "2".repeat(32)]: { item: "a", step: "extra", state: "in progress" },
      }),
      "e.json": JSON.stringify({
        item: "a",
        worker: "t-2",
        harness: "t3",
        run_id: "run-1",
        kind: "terminal",
        state: "done",
      }),
    },
  },
  {
    name: "lifecycle applies verified snapshot terminal and milestone",
    args: ["lifecycle", "p.md", "--snapshot", "s.json", ...NOW],
    files: {
      "p.md": boundPlan([boundRow]),
      "p.md.dispatch.json": JSON.stringify(launchBound),
      "s.json": JSON.stringify({
        repo: "orchard",
        owner_thread: "t-2",
        threads: [
          {
            id: "t-2",
            ref: "a",
            state: "done",
            role: "implementer",
            harness: "t3",
            run_id: "run-1",
            verified: { state: "done" },
          },
        ],
      }),
    },
  },
  {
    name: "lifecycle replays applied milestone without rewriting plan",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": boundPlan([boundRow]),
      "p.md.dispatch.json": JSON.stringify({
        ...launchBound,
        [replayKey]: {
          item: "a",
          thread: "t-2",
          step: "ev-replay",
          state: "in progress",
          event: replayEvent,
          before: {
            state: "in progress",
            owner: "no",
            ref: "#1",
            note: "",
            threads: "t-2",
            thread_harnesses: '{"t-2": "t3"}',
          },
          changes: { note: "still working" },
          report: true,
          applied: true,
        },
      }),
      "e.json": JSON.stringify(replayEvent),
    },
  },
  {
    name: "lifecycle refuses milestone replay with different fields",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": boundPlan([boundRow]),
      "p.md.dispatch.json": JSON.stringify({
        ...launchBound,
        [replayKey]: {
          item: "a",
          thread: "t-2",
          step: "ev-replay",
          state: "in progress",
          event: replayEvent,
          before: {
            state: "in progress",
            owner: "no",
            ref: "#1",
            note: "",
            threads: "t-2",
            thread_harnesses: '{"t-2": "t3"}',
          },
          changes: { note: "still working" },
          report: false,
          applied: true,
        },
      }),
      "e.json": JSON.stringify({ ...replayEvent, note: "changed" }),
    },
  },
  {
    name: "lifecycle milestone without owner thread prompts owner action",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": plan([boundRow], [], BOUND_HEAD, BOUND_SEP),
      "p.md.dispatch.json": JSON.stringify(launchBound),
      "e.json": JSON.stringify({
        item: "a",
        worker: "t-2",
        harness: "t3",
        run_id: "run-1",
        kind: "milestone",
        event_id: "ev-no-owner",
        note: "progress",
      }),
    },
  },
  {
    name: "lifecycle rejects suspicious snapshot repo",
    args: ["lifecycle", "p.md", "--snapshot", "s.json", ...NOW],
    files: {
      ...basePlan,
      "s.json": JSON.stringify({
        repo: "org/repo",
        owner_thread: "t-1",
        threads: [{ id: "t-1", ref: "a", state: "running", role: "orchestrator" }],
      }),
    },
  },
  {
    name: "lifecycle rejects percent-encoded event_id",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      ...basePlan,
      "e.json": JSON.stringify({
        item: "a",
        worker: "t-2",
        harness: "t3",
        run_id: "run-1",
        kind: "milestone",
        event_id: "event%2D1",
        note: "progress",
      }),
    },
  },
  {
    name: "lifecycle rejects percent-encoded terminal event_id",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      ...basePlan,
      "e.json": JSON.stringify({
        item: "a",
        worker: "t-2",
        harness: "t3",
        run_id: "run-1",
        kind: "terminal",
        event_id: "event%2D1",
        state: "done",
      }),
    },
  },
  {
    name: "lifecycle accepts 201-char ASCII event_id",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      ...basePlan,
      "e.json": JSON.stringify({
        item: "a",
        worker: "t-2",
        harness: "t3",
        run_id: "run-1",
        kind: "milestone",
        event_id: "e".repeat(201),
        note: "progress",
      }),
    },
  },
  {
    name: "lifecycle repeated --snapshot uses last value",
    args: ["lifecycle", "p.md", "--snapshot", "missing.json", "--snapshot", "s.json", ...NOW],
    files: { ...basePlan, "s.json": emptySnap },
  },
  {
    name: "lifecycle repeated --now uses last value",
    args: ["lifecycle", "p.md", "--snapshot", "s.json", "--now", "garbage", ...NOW],
    files: { ...basePlan, "s.json": emptySnap },
  },
  {
    name: "lifecycle repeated --event-file uses last value",
    args: ["lifecycle", "p.md", "--event-file", "missing.json", "--event-file", "e.json", ...NOW],
    files: {
      ...basePlan,
      "e.json": JSON.stringify({
        item: "a",
        worker: "t-2",
        harness: "t3",
        run_id: "run-1",
        kind: "milestone",
        event_id: "event%2D1",
        note: "progress",
      }),
    },
  },
  {
    name: "lifecycle --event-file and --snapshot clash still defers",
    args: ["lifecycle", "p.md", "--event-file", "e.json", "--snapshot", "s.json", ...NOW],
    files: { ...basePlan, "e.json": "{}", "s.json": emptySnap },
    defers: true,
  },
]);

void test("lifecycle reports conflict when plan changed before milestone finish", () => {
  const conflictCase: Case = {
    name: "lifecycle-conflict",
    env: { AO_HOST_ID: "fixture" },
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": boundPlan([
        `| a | First | in progress | #1 | no | t-2 | {"t-2": "t3"} | manual edit |  |  |`,
      ]),
      "p.md.dispatch.json": JSON.stringify({
        ...launchBound,
        [conflictKey]: {
          item: "a",
          thread: "t-2",
          step: "ev-conflict",
          state: "in progress",
          event: conflictEvent,
          before: {
            state: "in progress",
            owner: "no",
            ref: "#1",
            note: "",
            threads: "t-2",
            thread_harnesses: '{"t-2": "t3"}',
          },
          changes: { note: "new note" },
          report: false,
        },
      }),
      "e.json": JSON.stringify(conflictEvent),
    },
  };
  const pyBox = build(conflictCase);
  const tsBox = build(conflictCase);
  try {
    const py = oracleRun(conflictCase, pyBox);
    const ts = guardDefer(["item", ...conflictCase.args], () =>
      runPlansItem(conflictCase.args, envOf(tsBox, conflictCase)),
    );
    assert.equal(ts.status, "handled");
    assert.equal(ts.exitCode, py.status);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.equal(
      readFileSync(join(tsBox.work, "p.md"), "utf8"),
      readFileSync(join(pyBox.work, "p.md"), "utf8"),
    );
    assert.equal(
      readFileSync(join(tsBox.work, "p.md.dispatch.json"), "utf8"),
      readFileSync(join(pyBox.work, "p.md.dispatch.json"), "utf8"),
    );
    const expectedRef = `work/${gateLabel(`${gateDigest([join(tsBox.work, "p.md"), conflictKey]).slice(0, 12)}:${gateLabel("a")}`)}`;
    const pyRow = JSON.parse(readFileSync(join(pyBox.home, "ledger.jsonl"), "utf8")) as Record<
      string,
      unknown
    >;
    const tsRow = JSON.parse(readFileSync(join(tsBox.home, "ledger.jsonl"), "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(tsRow.ref, expectedRef);
    assert.equal(tsRow.event, pyRow.event);
    assert.equal(tsRow.gate, pyRow.gate);
    assert.equal(tsRow.reason, pyRow.reason);
    const pyGates = Object.values(
      JSON.parse(readFileSync(join(pyBox.home, "ledger.jsonl.gates.json"), "utf8")) as Record<
        string,
        Record<string, unknown>
      >,
    )[0];
    const tsGates = Object.values(
      JSON.parse(readFileSync(join(tsBox.home, "ledger.jsonl.gates.json"), "utf8")) as Record<
        string,
        Record<string, unknown>
      >,
    )[0];
    assert.ok(pyGates !== undefined && tsGates !== undefined);
    assert.equal(tsGates.inputs, pyGates.inputs);
    assert.equal(tsGates.reason, pyGates.reason);
  } finally {
    rmSync(pyBox.dir, { recursive: true, force: true });
    rmSync(tsBox.dir, { recursive: true, force: true });
  }
});
