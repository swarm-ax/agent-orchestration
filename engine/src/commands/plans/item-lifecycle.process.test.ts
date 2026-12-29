import { NOW, plan, row, runCases } from "./item-harness.process.test.ts";

const active = row("a", "First", "in progress");
const basePlan = { "p.md": plan([active]) };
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
    name: "lifecycle defer codex",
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
    defers: true,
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
    name: "lifecycle defer matched unsettled request",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      ...basePlan,
      "p.md.dispatch.json": JSON.stringify({
        ["launch-" + "1".repeat(32)]: { item: "a", step: "review", state: "in progress" },
      }),
      "e.json": JSON.stringify({
        item: "a",
        worker: "t-2",
        harness: "t3",
        run_id: "run-1",
        kind: "milestone",
        event_id: "ev-1",
        request_id: "launch-" + "1".repeat(32),
        note: "progress",
      }),
    },
    defers: true,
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
