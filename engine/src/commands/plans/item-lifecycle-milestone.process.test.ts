import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { guardDefer, tree } from "../../slice-router/host-shape/tree.ts";
import { gateDigest, gateLabel } from "../ledger/gate-rows.ts";
import { transition } from "./completion-receipts.ts";
import { runPlansItem } from "./entry.ts";
import { build, NOW, plan, runCases, type Case } from "./item-harness.process.test.ts";

const BOUND_HEAD =
  "| ID | Item | State | PR / issue | Needs owner | Threads | Thread harnesses | Note | After | Updated |";
const BOUND_SEP = "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |";
const boundRow = `| a | First | in progress | #1 | no | t-2 | {"t-2": "t3"} |  |  |  |`;
const doneRow = `| a | First | done | #1 | no | t-2 | {"t-2": "t3"} |  |  |  |`;
const boundPlan = (rows: string[], extra = ["Owner thread: t-owner"]) =>
  plan(rows, extra, BOUND_HEAD, BOUND_SEP);
const launchKey = "launch-" + "1".repeat(32);
const launchUnsettled = { [launchKey]: { item: "a", step: "review", state: "in progress" } };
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
const conflictBook = {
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
};

await runCases([
  {
    name: "milestone unsettled request binds worker and keeps changes key order",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": plan(
        [`| a | First | in progress | #1 | no |  |  |  |  |`],
        ["Owner thread: t-owner"],
      ),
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
    name: "milestone changing state and owner sets asked_at and clears rejected_decisions",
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
    name: "milestone note-only is silent under default report_progress",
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
    name: "milestone note-only reports under supervision.report_progress=always",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    home: { "assets.yaml": "preferences:\n  supervision:\n    report_progress: always\n" },
    files: {
      "p.md": boundPlan([boundRow]),
      "p.md.dispatch.json": JSON.stringify(launchBound),
      "e.json": JSON.stringify({
        item: "a",
        worker: "t-2",
        harness: "t3",
        run_id: "run-1",
        kind: "milestone",
        event_id: "ev-always",
        note: "still working",
      }),
    },
  },
  {
    name: "milestone defers on Supervision policy override",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": boundPlan([boundRow]),
      "p.md.dispatch.json": JSON.stringify(launchBound),
      "AGENTS.md": '## Orchestration\n\n- Supervision: {"report_progress": "always"}\n',
      "e.json": JSON.stringify(replayEvent),
    },
    defers: true,
  },
  {
    name: "milestone refuses state change on done item",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": boundPlan([doneRow]),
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
    name: "milestone replay returns stored report without rewriting plan",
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
    name: "milestone replay refuses changed fields",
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
      "e.json": JSON.stringify({ ...replayEvent, note: "different" }),
    },
  },
  {
    name: "milestone without owner thread uses T3CODE_THREAD_ID",
    env: { T3CODE_THREAD_ID: "t-env" },
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": boundPlan([boundRow], []),
      "p.md.dispatch.json": JSON.stringify(launchBound),
      "e.json": JSON.stringify({
        item: "a",
        worker: "t-2",
        harness: "t3",
        run_id: "run-1",
        kind: "milestone",
        event_id: "ev-owner",
        note: "progress",
      }),
    },
  },
  {
    name: "milestone relay state uses Unicode casefold matching Python",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": boundPlan([
        `| a | First | blocked: Straße | #1 | no | t-2 | {"t-2": "t3"} |  |  |  |`,
      ]),
      "p.md.dispatch.json": JSON.stringify(launchBound),
      "e.json": JSON.stringify({
        item: "a",
        worker: "t-2",
        harness: "t3",
        run_id: "run-1",
        kind: "milestone",
        event_id: "ev-casefold",
        state: "blocked: STRASSE",
      }),
    },
  },
  {
    name: "multi-event snapshot containing milestone defers with zero writes",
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
            state: "running",
            role: "implementer",
            harness: "t3",
            run_id: "run-1",
            verified: { event_id: "ev-1", note: "one" },
          },
          {
            id: "t-3",
            ref: "a",
            state: "running",
            role: "implementer",
            harness: "t3",
            run_id: "run-2",
            verified: { event_id: "ev-2", note: "two" },
          },
        ],
      }),
    },
    defers: true,
  },
]);

void test("milestone conflict records gate hold matching Python and literal fields", () => {
  const c: Case = {
    name: "milestone-conflict",
    env: { AO_HOST_ID: "fixture" },
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": boundPlan([
        `| a | First | in progress | #1 | no | t-2 | {"t-2": "t3"} | manual |  |  |`,
      ]),
      "p.md.dispatch.json": JSON.stringify(conflictBook),
      "e.json": JSON.stringify(conflictEvent),
    },
  };
  const pyBox = build(c);
  const tsBox = build(c);
  const pyScript = new URL(
    "../../../../skills/agent-orchestration/scripts/orch.py",
    import.meta.url,
  ).pathname;
  try {
    const py = spawnSync("python3", [pyScript, "item", ...c.args], {
      cwd: pyBox.work,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: pyBox.home,
        AGENT_ORCHESTRATION_ASSETS: join(pyBox.home, "assets.yaml"),
        AO_HOST_ID: "fixture",
        _AO_HANDED_OFF: "1",
      },
    });
    const ts = guardDefer(["item", ...c.args], () =>
      runPlansItem(c.args, {
        cwd: tsBox.work,
        assetsPath: join(tsBox.home, "assets.yaml"),
        home: tsBox.home,
        repoRoot: tsBox.work,
        env: { PATH: process.env.PATH ?? "", AO_HOST_ID: "fixture" },
      }),
    );
    assert.equal(ts.status, "handled", JSON.stringify(ts));
    assert.equal(ts.exitCode, 1);
    assert.equal(ts.exitCode, py.status);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    assert.ok(ts.stdout.includes("conflict: reconcile milestone on a (changed fields: note)"));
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
    assert.equal(tsRow.event, "gate");
    assert.equal(tsRow.gate, "item-lifecycle");
    assert.equal(tsRow.reason, "milestone-conflict");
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

void test("milestone conflict defers read-only on unsafe gate lock mode (#3000)", () => {
  const c: Case = {
    name: "milestone-conflict-unsafe-lock",
    env: { AO_HOST_ID: "fixture" },
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": boundPlan([
        `| a | First | in progress | #1 | no | t-2 | {"t-2": "t3"} | manual |  |  |`,
      ]),
      "p.md.dispatch.json": JSON.stringify(conflictBook),
      "e.json": JSON.stringify(conflictEvent),
    },
    home: { "assets.yaml": "{}\n", "ledger.jsonl.gates.json.lock.sqlite": "" },
  };
  const box = build(c);
  chmodSync(join(box.home, "ledger.jsonl.gates.json.lock.sqlite"), 0o644);
  try {
    const before = [tree(box.home), tree(box.work)];
    const ts = guardDefer(["item", ...c.args], () =>
      runPlansItem(c.args, {
        cwd: box.work,
        assetsPath: join(box.home, "assets.yaml"),
        home: box.home,
        repoRoot: box.work,
        env: { PATH: process.env.PATH ?? "", AO_HOST_ID: "fixture" },
      }),
    );
    assert.equal(ts.status, "defer", JSON.stringify(ts));
    assert.deepEqual([tree(box.home), tree(box.work)], before);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

void test("milestone leaves plan untouched when pre-write receipt fails under ulimit -f", () => {
  const bigBook: Record<string, unknown> = { ...launchBound };
  for (let i = 0; i < 200; i++) {
    bigBook["launch-" + i.toString(16).padStart(32, "0")] = {
      item: "z",
      step: "s",
      state: "pending",
      retired: "item closed",
    };
  }
  const padBody = JSON.stringify(bigBook, null, 2) + "\n";
  const c: Case = {
    name: "milestone-ulimit",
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
      "p.md.dispatch.json": padBody,
      "e.json": JSON.stringify({
        item: "a",
        worker: "t-2",
        harness: "t3",
        run_id: "run-1",
        kind: "milestone",
        event_id: "ev-ulimit",
        note: "progress",
      }),
    },
  };
  const pyBox = build(c);
  const tsBox = build(c);
  const entry = new URL("./entry.ts", import.meta.url).pathname;
  const pyScript = new URL(
    "../../../../skills/agent-orchestration/scripts/orch.py",
    import.meta.url,
  ).pathname;
  const scriptPath = join(tsBox.dir, "run.mjs");
  writeFileSync(
    scriptPath,
    `import { runPlansItem } from ${JSON.stringify(entry)};\n` +
      `const res = runPlansItem(${JSON.stringify(c.args)}, { cwd: ${JSON.stringify(tsBox.work)}, assetsPath: ${JSON.stringify(join(tsBox.home, "assets.yaml"))}, home: ${JSON.stringify(tsBox.home)}, repoRoot: ${JSON.stringify(tsBox.work)}, env: { PATH: process.env.PATH ?? "" } });\n` +
      `if (res.status !== "handled") { console.error(JSON.stringify(res)); process.exit(99); }\n` +
      `process.stdout.write(res.stdout);\nprocess.stderr.write(res.stderr);\nprocess.exit(res.exitCode);\n`,
  );
  const blocks = Math.floor(Buffer.byteLength(padBody) / 1024);
  try {
    const py = spawnSync(
      "bash",
      [
        "-c",
        `trap '' XFSZ; ulimit -f ${blocks}; exec python3 ${JSON.stringify(pyScript)} item ${c.args.map((a) => JSON.stringify(a)).join(" ")}`,
      ],
      {
        cwd: pyBox.work,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "",
          HOME: pyBox.home,
          AGENT_ORCHESTRATION_ASSETS: join(pyBox.home, "assets.yaml"),
          _AO_HANDED_OFF: "1",
        },
      },
    );
    const ts = spawnSync(
      "bash",
      [
        "-c",
        `trap '' XFSZ; ulimit -f ${blocks}; exec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`,
      ],
      { cwd: tsBox.work, encoding: "utf8", env: { PATH: process.env.PATH ?? "" } },
    );
    assert.equal(ts.status, 1, `expected exit 1, got ${ts.status}: ${ts.stderr}`);
    assert.equal(ts.status, py.status, py.stderr);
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

for (const [label, applied, extraFiles, home, reason] of [
  [
    "unapplied+policy",
    false,
    { "AGENTS.md": '## Orchestration\n\n- Supervision: {"report_progress": "always"}\n' },
    {},
    "repository policy overrides Supervision options",
  ],
  [
    "unapplied+unknown",
    false,
    {},
    { "assets.yaml": "preferences:\n  supervision:\n    report_progress: unknown\n" },
    "supervision.report_progress needs Python",
  ],
  [
    "applied+policy",
    true,
    { "AGENTS.md": '## Orchestration\n\n- Supervision: {"report_progress": "always"}\n' },
    {},
    "repository policy overrides Supervision options",
  ],
  [
    "applied+unknown",
    true,
    {},
    { "assets.yaml": "preferences:\n  supervision:\n    report_progress: unknown\n" },
    "supervision.report_progress needs Python",
  ],
] as const) {
  void test(`milestone replay defers read-only on supervision config (${label})`, () => {
    const args = ["lifecycle", "p.md", "--event-file", "e.json", ...NOW];
    const book = {
      ...launchBound,
      [conflictKey]: { ...conflictBook[conflictKey], ...(applied ? { applied: true } : {}) },
    };
    const box = build({
      name: `r1-${label}`,
      args,
      files: {
        "p.md": boundPlan([
          `| a | First | in progress | #1 | no | t-2 | {"t-2": "t3"} | old |  |  |`,
        ]),
        "p.md.dispatch.json": JSON.stringify(book),
        "e.json": JSON.stringify(conflictEvent),
        ...extraFiles,
      },
      home: { "assets.yaml": "{}\n", ...home },
    });
    try {
      const before = [tree(box.home), tree(box.work)];
      const ts = guardDefer(["item", ...args], () =>
        runPlansItem(args, {
          cwd: box.work,
          assetsPath: join(box.home, "assets.yaml"),
          home: box.home,
          repoRoot: box.work,
          env: { PATH: process.env.PATH ?? "", AO_HOST_ID: "fixture" },
        }),
      );
      assert.equal(ts.status, "defer", JSON.stringify(ts));
      assert.equal(ts.reason, reason, JSON.stringify(ts));
      assert.deepEqual([tree(box.home), tree(box.work)], before);
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });
}
