// Live drift check for the recorded tick fixtures: replays each scenario through Python
// `orch.py tick --plans-dir --snapshot` and compares with the recorded `python` results.
// Re-record with AO_RECORD_SUPERVISION=1 after an intended Python change.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { pythonRegex } from "../parity/regex.ts";
import type { ConversationRow, PlanInput } from "./entry.ts";

interface PythonTick {
  summary: string;
  blocks: string[];
  action: string;
  days: Record<string, string>;
  alerts: unknown[];
}

interface Tick {
  now: string;
  threads?: ConversationRow[];
  listing?: { coverage?: string; harness?: string };
  mine?: string;
  full?: boolean;
  python?: PythonTick;
}

interface Scenario {
  description: string;
  plans: PlanInput[];
  stall: { minutes: number; byWorkType?: Record<string, number> };
  ticks: Tick[];
}

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const orch = fileURLToPath(
  new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);

function planMarkdown(plan: PlanInput): string {
  const rows = plan.items.map((item) => {
    const harnesses = item.thread_harnesses ? JSON.stringify(item.thread_harnesses) : "";
    const needs = item.needs ? "yes" : "no";
    return `| ${item.id} | ${item.id} | ${item.state} | ${needs} | ${item.threads.join(", ")} | ${harnesses} |`;
  });
  return [
    `# ${plan.slug}`,
    "",
    "## Current state",
    "",
    ...(plan.owner === null ? [] : [`- Owner thread: ${plan.owner}`, ""]),
    "### Items",
    "| ID | Item | State | Needs owner | Threads | Thread harnesses |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

const block = pythonRegex(
  String.raw`^ {2}(?:(\S[^:]*?)(?: \(last activity [^)]*\))? for (\S+?)(?: \(\+\d+ assignments\))?: |(\S+?)(?: \(\+\d+ assignments\))? \| not open: )`,
);

function parse(stdout: string): Omit<PythonTick, "days" | "alerts"> {
  const lines = stdout.trimEnd().split("\n");
  const blocks = lines.flatMap((line) => {
    const match = block.exec(line);
    if (match === null) return [];
    return [match[3] === undefined ? `${match[1]} ${match[2]}` : `not open ${match[3]}`];
  });
  const action = lines.findLast((line) => line.startsWith("action: ")) ?? "";
  const summary = lines.find((line) => line.startsWith("conversations: ")) ?? "";
  return { summary, blocks, action: action.slice("action: ".length) };
}

function replay(scenario: Scenario): PythonTick[] {
  const root = mkdtempSync(join(tmpdir(), "orch-supervision-"));
  try {
    const plans = join(root, "plans");
    mkdirSync(plans);
    for (const plan of scenario.plans)
      writeFileSync(join(plans, `${plan.slug}.md`), planMarkdown(plan));
    const tick = {
      stall_minutes: scenario.stall.minutes,
      stall_minutes_by_work_type: scenario.stall.byWorkType ?? {},
    };
    writeFileSync(join(root, "assets.yaml"), `preferences:\n  tick: ${JSON.stringify(tick)}\n`);
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: root,
      XDG_DATA_HOME: join(root, "data"),
      XDG_STATE_HOME: join(root, "state"),
    };
    let threads: ConversationRow[] = [];
    return scenario.ticks.map((step) => {
      threads = step.threads ?? threads;
      writeFileSync(
        join(root, "snapshot.json"),
        JSON.stringify({ threads, listing: step.listing ?? {} }),
      );
      const args = [
        "-I",
        orch,
        "tick",
        "--plans-dir",
        plans,
        "--snapshot",
        join(root, "snapshot.json"),
      ];
      args.push("--assets", join(root, "assets.yaml"), "--now", step.now);
      if (step.mine !== undefined) args.push("--mine", step.mine);
      if (step.full === true) args.push("--full");
      const result = spawnSync("python3", args, { encoding: "utf8", env, cwd: root });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const state = JSON.parse(readFileSync(join(plans, ".conversations.tick.json"), "utf8")) as {
        days: Record<string, string>;
        alerts: unknown[];
      };
      return { ...parse(result.stdout), days: state.days, alerts: state.alerts };
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

void test("recorded tick fixtures match live Python tick", () => {
  const names = readdirSync(fixtures).filter((name) => name.endsWith(".json"));
  assert.ok(names.length >= 3);
  for (const name of names) {
    const path = join(fixtures, name);
    const scenario = JSON.parse(readFileSync(path, "utf8")) as Scenario;
    const live = replay(scenario);
    if (process.env.AO_RECORD_SUPERVISION === "1") {
      scenario.ticks.forEach((step, index) => {
        const fresh = live[index];
        if (fresh !== undefined) step.python = fresh;
      });
      writeFileSync(path, JSON.stringify(scenario, null, 2) + "\n");
      continue;
    }
    assert.deepEqual(
      live,
      scenario.ticks.map((step) => step.python),
      `${name}: re-record with AO_RECORD_SUPERVISION=1 if the Python change is intended`,
    );
  }
});
