// Differential tests for #498 (`self-assigned`) in native `tick` (#2043 cases C1-C4 plus DONE):
// `self-assigned` appears only in stdout and in-memory evaluation; `.conversations.tick.json`
// keeps Python's `finished-unreported` vocabulary so Python `board` and `tick` read it cleanly.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { runTick } from "./entry.ts";

const root = new URL("../../../..", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const DAY1 = "2026-03-04T05:06:07Z";
const DAY2 = "2026-03-05T05:06:07Z";
const OLD = "2026-03-04T01:00:00Z";
const header = "| ID | Item | State | Needs owner | Threads | Thread harnesses |";
const rule = "| --- | --- | --- | --- | --- | --- |";
const row = (id: string, threads = ""): string =>
  `| ${id} | ${id} title | in progress | no | ${threads} |  |`;
const plan = (owner: string, rows: string[]): string =>
  [
    "# plan",
    "",
    "## Current state",
    "",
    `- Owner thread: ${owner}`,
    "",
    "### Items",
    header,
    rule,
    ...rows,
    "",
  ].join("\n");
type Thread = Record<string, unknown>;
const thread = (id: string, outcome: string): Thread => ({
  id,
  status: "idle",
  last_run_outcome: outcome,
  last_activity_at: OLD,
});

// Approved #498 difference: Python prints `finished-unreported`; engine `tick` prints
// `self-assigned` with supervision/digest.ts's wording and #498's reconcile action.
const applySelfAssignedDiff = (stdout: string, withOtherBlock: boolean): string =>
  stdout
    .replace("1 finished-unreported", "1 self-assigned")
    .replace(
      "  finished-unreported for p/a-1: collect the worker's result and fill <state> with the resulting plan state",
      "  self-assigned for p/a-1: reconcile the item with its next milestone; no child result to collect",
    )
    .replace(
      "action: route the listed blocks\n",
      withOtherBlock
        ? "action: route the listed blocks; reconcile p/a-1 with its next milestone; no child result to collect\n"
        : "action: reconcile p/a-1 with its next milestone; no child result to collect\n",
    );

function makeBox(rows: string[], threads: Thread[], ledger?: string) {
  const dir = mkdtempSync(join(tmpdir(), "tick-self-assigned-"));
  const home = join(dir, "home");
  const ao = join(home, ".config/agent-orchestration");
  const plans = join(ao, "plans");
  const stateDir = join(home, ".local/state/agent-orchestration");
  const work = join(dir, "work");
  mkdirSync(plans, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(join(ao, "assets.yaml"), "preferences:\n  ledger:\n    usage_enabled: true\n");
  writeFileSync(join(stateDir, "host-id"), "00000000000000000000000000000001\n");
  writeFileSync(join(plans, "p.md"), plan("owner-1", rows));
  writeFileSync(join(work, "s.json"), JSON.stringify({ threads }));
  if (ledger !== undefined) writeFileSync(join(ao, "ledger.jsonl"), ledger);
  return {
    dir,
    home,
    work,
    assets: join(ao, "assets.yaml"),
    ledger: join(ao, "ledger.jsonl"),
    state: join(plans, ".conversations.tick.json"),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8", TZ: "UTC" },
  };
}

const pyRun = (box: ReturnType<typeof makeBox>, args: readonly string[]) =>
  spawnSync("python3", [orch, ...args], {
    cwd: box.work,
    env: { ...box.env, _AO_HANDED_OFF: "1" },
    encoding: "utf8",
  });

const natTick = (box: ReturnType<typeof makeBox>, args: readonly string[]) =>
  runTick(args, { cwd: box.work, assetsPath: box.assets, home: box.home, env: box.env });

const readLedgerSansId = (path: string) =>
  readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      delete parsed.idempotency_key;
      return parsed;
    });

await test("C1: engine tick then Python board matches Python tick then board (preserves sibling failed alert)", () => {
  const box = makeBox(
    [row("a-1", "owner-1"), row("a-2", "t-2")],
    [thread("owner-1", "completed"), thread("t-2", "failed")],
  );
  try {
    const argv = ["--snapshot", "s.json", "--now", DAY1];
    const pyTick = pyRun(box, ["tick", ...argv]);
    assert.equal(pyTick.status, 0, pyTick.stderr);
    const pyBoard = pyRun(box, ["board", "--now", DAY1]);
    rmSync(box.state);
    const nat = natTick(box, argv);
    assert.equal(nat.status, "handled", JSON.stringify(nat));
    assert.equal(nat.exitCode, 0);
    const natBoard = pyRun(box, ["board", "--now", DAY1]);
    assert.equal(natBoard.status, pyBoard.status);
    assert.equal(natBoard.stderr, pyBoard.stderr);
    assert.equal(natBoard.stdout, pyBoard.stdout);
    assert.equal(natBoard.stdout.includes("conversation state unreadable"), false);
    assert.equal(natBoard.stdout.includes("failed"), true);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("C2: engine tick outputs self-assigned while state file bytes equal Python's", () => {
  const box = makeBox([row("a-1", "owner-1")], [thread("owner-1", "completed")]);
  try {
    const argv = ["--snapshot", "s.json", "--now", DAY1];
    const py = pyRun(box, ["tick", ...argv]);
    const pyState = readFileSync(box.state, "utf8");
    rmSync(box.state);
    const nat = natTick(box, argv);
    assert.equal(nat.status, "handled", JSON.stringify(nat));
    assert.equal(nat.exitCode, py.status);
    assert.equal(nat.stderr, py.stderr);
    assert.equal(nat.stdout, applySelfAssignedDiff(py.stdout, false));
    assert.equal(
      nat.stdout.includes(
        "self-assigned for p/a-1: reconcile the item with its next milestone; no child result to collect",
      ),
      true,
    );
    assert.equal(nat.stdout.includes(" --state '<state>'"), true);
    assert.equal(readFileSync(box.state, "utf8"), pyState);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("C3: engine tick twice over its own state keeps self-assigned with no duplicate claim or stalled-tick row", () => {
  const box = makeBox(
    [row("a-1", "owner-1"), row("a-2", "t-2")],
    [thread("owner-1", "completed"), thread("t-2", "unknown")],
  );
  try {
    const day1Args = ["--snapshot", "s.json", "--now", DAY1];
    const py1 = pyRun(box, ["tick", ...day1Args]);
    const pyState1 = readFileSync(box.state, "utf8");
    const pyRows1 = readLedgerSansId(box.ledger);
    rmSync(box.state);
    rmSync(box.ledger);

    const nat1 = natTick(box, day1Args);
    assert.equal(nat1.status, "handled", JSON.stringify(nat1));
    assert.equal(nat1.exitCode, py1.status);
    assert.equal(nat1.stderr, py1.stderr);
    assert.equal(nat1.stdout, applySelfAssignedDiff(py1.stdout, true));
    assert.equal(readFileSync(box.state, "utf8"), pyState1);
    assert.deepEqual(readLedgerSansId(box.ledger), pyRows1);
    assert.equal(readLedgerSansId(box.ledger).length, 1);

    // Second tick on the same day: still classifies as self-assigned, no duplicate claim or row.
    const nat2 = natTick(box, day1Args);
    assert.equal(nat2.status, "handled", JSON.stringify(nat2));
    assert.equal(nat2.exitCode, 0);
    assert.equal(nat2.stderr, "");
    assert.equal(nat2.stdout, "conversations: 1 self-assigned, 1 stalled\naction: none\n");
    assert.equal(readFileSync(box.state, "utf8"), pyState1);
    assert.equal(readLedgerSansId(box.ledger).length, 1);

    // Next-day tick rereads its own Python-shaped state and still emits self-assigned cleanly.
    const nat3 = natTick(box, ["--snapshot", "s.json", "--now", DAY2]);
    assert.equal(nat3.status, "handled", JSON.stringify(nat3));
    assert.equal(nat3.exitCode, 0);
    assert.equal(nat3.stdout.includes("1 self-assigned, 1 stalled"), true);
    assert.equal(
      readFileSync(box.state, "utf8").includes('"classification": "finished-unreported"'),
      true,
    );
    assert.equal(readLedgerSansId(box.ledger).length, 2);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("C4: engine tick then Python tick continues identically to after a Python tick", () => {
  const pyBox = makeBox([row("a-1", "owner-1")], [thread("owner-1", "completed")]);
  const mixBox = makeBox([row("a-1", "owner-1")], [thread("owner-1", "completed")]);
  try {
    const day1 = ["--snapshot", "s.json", "--now", DAY1];
    const day2 = ["--snapshot", "s.json", "--now", DAY2];
    assert.equal(pyRun(pyBox, ["tick", ...day1]).status, 0);
    const nat = natTick(mixBox, day1);
    assert.equal(nat.status, "handled", JSON.stringify(nat));
    assert.equal(nat.exitCode, 0);

    for (const args of [day1, day2]) {
      const pyCont = pyRun(pyBox, ["tick", ...args]);
      const mixCont = pyRun(mixBox, ["tick", ...args]);
      assert.equal(mixCont.status, pyCont.status);
      assert.equal(mixCont.stderr, pyCont.stderr);
      assert.equal(
        mixCont.stdout.replaceAll(mixBox.dir, "<dir>"),
        pyCont.stdout.replaceAll(pyBox.dir, "<dir>"),
      );
      assert.equal(readFileSync(mixBox.state, "utf8"), readFileSync(pyBox.state, "utf8"));
    }
  } finally {
    rmSync(pyBox.dir, { recursive: true, force: true });
    rmSync(mixBox.dir, { recursive: true, force: true });
  }
});

await test("DONE: self-assigned owner thread is excluded from active tier-action checks", () => {
  const fastRow =
    JSON.stringify({
      event: "usage",
      tier_thread: "owner-1",
      service_tier: "fast",
      provider: "codex",
      ts: "2026-03-04T01:00:00+00:00",
    }) + "\n";
  const box = makeBox([row("a-1", "owner-1")], [thread("owner-1", "completed")], fastRow);
  try {
    const nat = natTick(box, ["--snapshot", "s.json", "--now", DAY1]);
    assert.equal(nat.status, "handled", JSON.stringify(nat));
    assert.equal(nat.exitCode, 0);
    assert.equal(nat.stdout.includes("1 self-assigned"), true);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});
