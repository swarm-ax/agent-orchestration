import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { transition } from "./completion-receipts.ts";
import { build, NOW, plan, row, runCases, type Case } from "./item-harness.process.test.ts";

const active = row("a", "First", "in progress");
const basePlan = { "p.md": plan([active]) };
const BOUND_HEAD =
  "| ID | Item | State | PR / issue | Needs owner | Threads | Thread harnesses | Note | After | Updated |";
const BOUND_SEP = "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |";
const boundRow = `| a | First | in progress | #1 | no | t-2 | {"t-2": "t3"} |  |  |  |`;
const boundRowB = `| b | Second | in progress | #2 | no | t-3 | {"t-3": "t3"} |  |  |  |`;
const nextRow = `| b | Second | pending | #2 | no |  |  |  | a |  |`;
const boundPlan = (rows: string[], extra = ["Owner thread: t-owner"]) =>
  plan(rows, extra, BOUND_HEAD, BOUND_SEP);
const launchKey = "launch-" + "1".repeat(32);
const launchKeyB = "launch-" + "2".repeat(32);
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
const launchBoth = {
  ...launchBound,
  [launchKeyB]: {
    item: "b",
    step: "review",
    state: "in progress",
    thread: "t-3",
    harness: "t3",
    run: "run-2",
  },
};
const completeKey = transition("complete", "a", "t-2", "run-1");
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
    name: "lifecycle terminal event without owner thread prompts owner action",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": boundPlan([boundRow], []),
      "p.md.dispatch.json": JSON.stringify(launchBound),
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
    name: "lifecycle terminal event refuses changed target on replay",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": boundPlan([boundRow]),
      "p.md.dispatch.json": JSON.stringify({
        ...launchBound,
        [completeKey]: {
          item: "a",
          thread: "t-2",
          step: "run-1",
          state: "in progress",
          target: "blocked",
          applied: true,
        },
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
    name: "lifecycle applies verified snapshot terminal event",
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
  // F1: multi-event snapshot partial write defers cleanly with zero writes
  {
    name: "lifecycle multi-event snapshot defers when second event has unmatched worker",
    args: ["lifecycle", "p.md", "--snapshot", "s.json", ...NOW],
    files: {
      "p.md": boundPlan([boundRow, boundRowB]),
      "p.md.dispatch.json": JSON.stringify(launchBoth),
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
          {
            id: "t-9",
            ref: "b",
            state: "done",
            role: "implementer",
            harness: "t3",
            run_id: "run-2",
            verified: { state: "done" },
          },
        ],
      }),
    },
    defers: true,
  },
  {
    name: "lifecycle multi-event snapshot defers when second event references missing item",
    args: ["lifecycle", "p.md", "--snapshot", "s.json", ...NOW],
    files: {
      "p.md": boundPlan([boundRow, boundRowB]),
      "p.md.dispatch.json": JSON.stringify(launchBoth),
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
          {
            id: "t-3",
            ref: "zz",
            state: "done",
            role: "implementer",
            harness: "t3",
            run_id: "run-2",
            verified: { state: "done" },
          },
        ],
      }),
    },
    defers: true,
  },
  {
    name: "lifecycle multi-event snapshot applies both valid terminal events",
    args: ["lifecycle", "p.md", "--snapshot", "s.json", ...NOW],
    files: {
      "p.md": boundPlan([boundRow, boundRowB]),
      "p.md.dispatch.json": JSON.stringify(launchBoth),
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
          {
            id: "t-3",
            ref: "b",
            state: "done",
            role: "implementer",
            harness: "t3",
            run_id: "run-2",
            verified: { state: "done" },
          },
        ],
      }),
    },
  },
  // F2: harness thread ID lookup matches Python exactly
  ...(
    [
      ["T3CODE_THREAD_ID only", { T3CODE_THREAD_ID: "t-env" }],
      ["CODEX_THREAD_ID only", { CODEX_THREAD_ID: "c-env" }],
      ["both T3 and Codex set", { T3CODE_THREAD_ID: "t-env", CODEX_THREAD_ID: "c-env" }],
      ["blank T3 falls back to Codex", { T3CODE_THREAD_ID: "   ", CODEX_THREAD_ID: "c-env" }],
      [
        "explicit codex harness overrides T3",
        {
          AGENT_ORCHESTRATION_HARNESS: "codex",
          T3CODE_THREAD_ID: "t-env",
          CODEX_THREAD_ID: "c-env",
        },
      ],
    ] as const
  ).map(([label, env]) => ({
    name: `lifecycle owner action with ${label}`,
    env: { ...env },
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": boundPlan([boundRow], []),
      "p.md.dispatch.json": JSON.stringify(launchBound),
      "e.json": terminalEvent,
    },
  })),
  // F4: hand-edited milestone receipts with non-string values or integer keys defer before writing
  {
    name: "lifecycle defers on milestone receipt with non-string values",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": boundPlan([boundRow]),
      "p.md.dispatch.json":
        `{"${launchKey}":${JSON.stringify(launchBound[launchKey])},` +
        `"milestone-${"a".repeat(32)}":{"item":"a","thread":"t-2","step":"ev","state":"in progress",` +
        `"report":false,"event":{"f":1.0,"big":12345678901234567890},"before":{},"changes":{}}}`,
      "e.json": terminalEvent,
    },
    defers: true,
  },
  {
    name: "lifecycle defers on milestone receipt with integer-ordered keys",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": boundPlan([boundRow]),
      "p.md.dispatch.json":
        `{"${launchKey}":${JSON.stringify(launchBound[launchKey])},` +
        `"milestone-${"b".repeat(32)}":{"item":"a","thread":"t-2","step":"ev","state":"in progress",` +
        `"report":false,"event":{"2":"x","1":"y"},"before":{},"changes":{}}}`,
      "e.json": terminalEvent,
    },
    defers: true,
  },
  // F6: kill surviving run-id and !done(row.state) mutants
  {
    name: "lifecycle terminal event rejects mismatched run_id on bound worker",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": boundPlan([boundRow]),
      "p.md.dispatch.json": JSON.stringify(launchBound),
      "e.json": JSON.stringify({
        item: "a",
        worker: "t-2",
        harness: "t3",
        run_id: "run-other",
        kind: "terminal",
        state: "done",
      }),
    },
  },
  {
    name: "lifecycle terminal event does not overwrite already-done item",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": boundPlan([`| a | First | done | #1 | no | t-2 | {"t-2": "t3"} |  |  |  |`]),
      "p.md.dispatch.json": JSON.stringify({
        ...launchBound,
        [completeKey]: {
          item: "a",
          thread: "t-2",
          step: "run-1",
          state: "done",
          target: "blocked",
        },
      }),
      "e.json": JSON.stringify({
        item: "a",
        worker: "t-2",
        harness: "t3",
        run_id: "run-1",
        kind: "terminal",
        state: "blocked",
      }),
    },
  },
]);

// F3: failing receipt write (ulimit -f 24, ~39 KB .dispatch.json) must leave the plan untouched.
void test("lifecycle leaves plan untouched when pre-write receipt fails under ulimit -f", () => {
  const bigBook: Record<string, unknown> = { ...launchBound };
  for (let i = 0; i < 300; i++) {
    const key = "launch-" + i.toString(16).padStart(32, "0");
    bigBook[key] = { item: "z", step: "s", state: "pending", retired: "item closed" };
  }
  const c: Case = {
    name: "f3-ulimit",
    args: [
      "lifecycle",
      "p.md",
      "--event-file",
      "e.json",
      "--now",
      "2026-02-03T04:05:06.123456+00:00",
    ],
    files: {
      "p.md": boundPlan([boundRow]),
      "p.md.dispatch.json": JSON.stringify(bigBook, null, 2) + "\n",
      "e.json": terminalEvent,
    },
  };
  const pyBox = build(c);
  const tsBox = build(c);
  const entry = new URL("./entry.ts", import.meta.url).pathname;
  const scriptPath = join(tsBox.dir, "run.mjs");
  const assets = join(tsBox.home, "assets.yaml");
  writeFileSync(
    scriptPath,
    `import { runPlansItem } from ${JSON.stringify(entry)};\n` +
      `const args = ${JSON.stringify(c.args)};\n` +
      `const res = runPlansItem(args, { cwd: ${JSON.stringify(tsBox.work)}, assetsPath: ${JSON.stringify(assets)}, home: ${JSON.stringify(tsBox.home)}, repoRoot: ${JSON.stringify(tsBox.work)}, env: { PATH: process.env.PATH ?? "" } });\n` +
      `if (res.status !== "handled") { console.error(JSON.stringify(res)); process.exit(99); }\n` +
      `process.stdout.write(res.stdout);\n` +
      `process.stderr.write(res.stderr);\n` +
      `process.exit(res.exitCode);\n`,
  );
  try {
    const pyScript = new URL(
      "../../../../skills/agent-orchestration/scripts/orch.py",
      import.meta.url,
    ).pathname;
    const py = spawnSync(
      "bash",
      [
        "-c",
        `trap '' XFSZ; ulimit -f 24; exec python3 ${JSON.stringify(pyScript)} item ${c.args.map((a) => JSON.stringify(a)).join(" ")}`,
      ],
      {
        cwd: pyBox.work,
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", HOME: pyBox.home },
      },
    );
    const ts = spawnSync(
      "bash",
      [
        "-c",
        `trap '' XFSZ; ulimit -f 24; exec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`,
      ],
      { cwd: tsBox.work, encoding: "utf8", env: { PATH: process.env.PATH ?? "" } },
    );
    assert.equal(ts.status, 1, `expected exit 1, got ${ts.status}: ${ts.stderr}`);
    assert.equal(ts.status, py.status, `py stderr: ${py.stderr}`);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.equal(readFileSync(join(tsBox.work, "p.md"), "utf8"), boundPlan([boundRow]));
    assert.equal(
      readFileSync(join(tsBox.work, "p.md"), "utf8"),
      readFileSync(join(pyBox.work, "p.md"), "utf8"),
    );
    assert.equal(
      readFileSync(join(tsBox.work, "p.md.dispatch.json"), "utf8"),
      readFileSync(join(pyBox.work, "p.md.dispatch.json"), "utf8"),
    );
  } finally {
    rmSync(pyBox.dir, { recursive: true, force: true });
    rmSync(tsBox.dir, { recursive: true, force: true });
  }
});
