import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { build, NOW, plan, type Case } from "./item-harness.process.test.ts";

const BOUND_HEAD =
  "| ID | Item | State | PR / issue | Needs owner | Threads | Thread harnesses | Note | After | Updated |";
const BOUND_SEP = "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |";
const boundRow = `| a | First | in progress | #1 | no | t-2 | {"t-2": "t3"} |  |  |  |`;
const boundRowB = `| b | Second | in progress | #2 | no | t-3 | {"t-3": "t3"} |  |  |  |`;
const boundPlan = (rows: string[]) => plan(rows, ["Owner thread: t-owner"], BOUND_HEAD, BOUND_SEP);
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
const terminalEvent = JSON.stringify({
  item: "a",
  worker: "t-2",
  harness: "t3",
  run_id: "run-1",
  kind: "terminal",
  state: "done",
});

function paddedBook(base: Record<string, unknown>, targetBytes: number): string {
  const book: Record<string, unknown> = { ...base };
  for (let i = 0; i < 200; i++) {
    book["launch-" + i.toString(16).padStart(32, "0")] = {
      item: "z",
      step: "s",
      state: "pending",
      retired: "item closed",
    };
  }
  const body = JSON.stringify(book, null, 2) + "\n";
  const pad = targetBytes - Buffer.byteLength(body);
  if (pad <= 0) return body;
  const key = "launch-" + "f".repeat(32);
  const filler = "x".repeat(Math.max(1, pad - 92));
  book[key] = { item: "z", step: filler, state: "pending", retired: "item closed" };
  let out = JSON.stringify(book, null, 2) + "\n";
  while (Buffer.byteLength(out) < targetBytes) {
    (book[key] as { step: string }).step += "x";
    out = JSON.stringify(book, null, 2) + "\n";
  }
  while (Buffer.byteLength(out) > targetBytes) {
    const rec = book[key] as { step: string };
    rec.step = rec.step.slice(0, -1);
    out = JSON.stringify(book, null, 2) + "\n";
  }
  return out;
}

function compareUnderUlimit(
  c: Case,
  blocks: number,
  expectPlan: string,
): { py: string; ts: string } {
  const pyBox = build(c);
  const tsBox = build(c);
  const entry = new URL("./entry.ts", import.meta.url).pathname;
  const pyScript = new URL(
    "../../../../skills/agent-orchestration/scripts/orch.py",
    import.meta.url,
  ).pathname;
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
    const py = spawnSync(
      "bash",
      [
        "-c",
        `trap '' XFSZ; ulimit -f ${blocks}; exec python3 ${JSON.stringify(pyScript)} item ${c.args.map((a) => JSON.stringify(a)).join(" ")}`,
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
        `trap '' XFSZ; ulimit -f ${blocks}; exec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`,
      ],
      { cwd: tsBox.work, encoding: "utf8", env: { PATH: process.env.PATH ?? "" } },
    );
    assert.equal(ts.status, 1, `expected exit 1, got ${ts.status}: ${ts.stderr}`);
    assert.equal(ts.status, py.status, `py stderr: ${py.stderr}`);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(ts.stderr, py.stderr);
    const tsPlan = readFileSync(join(tsBox.work, "p.md"), "utf8");
    const pyPlan = readFileSync(join(pyBox.work, "p.md"), "utf8");
    assert.equal(tsPlan, pyPlan);
    if (expectPlan !== "") assert.equal(tsPlan, expectPlan);
    const tsReceipts = readFileSync(join(tsBox.work, "p.md.dispatch.json"), "utf8");
    const pyReceipts = readFileSync(join(pyBox.work, "p.md.dispatch.json"), "utf8");
    assert.equal(tsReceipts, pyReceipts);
    return { py: pyReceipts, ts: tsReceipts };
  } finally {
    rmSync(pyBox.dir, { recursive: true, force: true });
    rmSync(tsBox.dir, { recursive: true, force: true });
  }
}

// F3: failing receipt write (ulimit -f 24, ~39 KB .dispatch.json) leaves the plan untouched.
void test("lifecycle leaves plan untouched when pre-write receipt fails under ulimit -f", () => {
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
      "p.md.dispatch.json": paddedBook(launchBound, 39 * 1024),
      "e.json": terminalEvent,
    },
  };
  compareUnderUlimit(c, 24, boundPlan([boundRow]));
});

// N1a: two-event snapshot failing on the second event's receipt write leaves row a done + applied:true and row b in progress.
void test("lifecycle two-event snapshot matches Python when second receipt write fails under ulimit -f", () => {
  const blocks = 40;
  const limit = blocks * 1024;
  const c: Case = {
    name: "n1a-ulimit",
    args: ["lifecycle", "p.md", "--snapshot", "s.json", ...NOW],
    files: {
      "p.md": boundPlan([boundRow, boundRowB]),
      "p.md.dispatch.json": paddedBook(launchBoth, limit - 230),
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
  };
  const { ts } = compareUnderUlimit(c, blocks, "");
  assert.ok(ts.includes('"applied": true'), "first event receipt must keep applied: true");
  assert.ok(!ts.includes('"step": "run-2"'), "second event must not persist partial receipt");
});

// N1b: one-event completion plus pending launch retirement keeps applied:true when retirement write fails.
void test("lifecycle keeps applied:true when pending launch retirement write fails under ulimit -f", () => {
  const blocks = 40;
  const limit = blocks * 1024;
  const withPending = {
    ...launchBound,
    ["launch-" + "3".repeat(32)]: { item: "a", step: "extra", state: "in progress" },
  };
  const c: Case = {
    name: "n1b-ulimit",
    args: ["lifecycle", "p.md", "--event-file", "e.json", ...NOW],
    files: {
      "p.md": boundPlan([boundRow]),
      "p.md.dispatch.json": paddedBook(withPending, limit - 200),
      "e.json": terminalEvent,
    },
  };
  const { ts } = compareUnderUlimit(c, blocks, "");
  assert.ok(ts.includes('"applied": true'), "applied: true must persist before retirement write");
  assert.ok(
    !ts.includes('"step": "extra",\n    "state": "in progress",\n    "retired": "item closed"'),
  );
});
