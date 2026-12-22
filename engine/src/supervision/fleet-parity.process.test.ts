// Fleet parity (#615 S3d): live Python `orch.py tick` over the seeded fleet fixtures must match the
// recordings in fixtures/fleet/, which fleet-replay.test.ts replays through the TS evaluator.
// - Per plan (up to 30 repos): each plan alone in its own plans dir, with its own claim state
//   carried between ticks, under `--full`. Days, alerts and action parts are unioned over plans, so
//   a claim key two plans share collapses to one. The #498 plan is left out of the union; its
//   Python classifications are recorded separately.
// - All plans: one plans dir without the #498 plan, Python's default caps (no --full).
// Re-record with AO_RECORD_SUPERVISION=1 after an intended Python or fixture change.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import {
  FLEET_SIZES,
  PER_PLAN_MAX,
  actionParts,
  fleetCase,
  planMarkdown,
  sortedDays,
  type AggregateTick,
  type FleetCase,
  type FleetRecording,
  type PerPlanTick,
} from "./fixtures/fleet.ts";
import type { PlanInput } from "./model.ts";

const SEED = 615;
const recordings = join(import.meta.dirname, "fixtures", "fleet");
const orch = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const block = pythonRegex(
  String.raw`^ {2}(?:(\S[^:]*?)(?: \(last activity [^)]*\))? for (\S+?)(?: \(\+\d+ assignments\))?: |(\S+?)(?: \(\+\d+ assignments\))? \| not open: )`,
);

interface Run {
  stdout: string;
  days: Record<string, string>;
  alerts: { plan: string; classification: string }[];
}

/** A plans dir that keeps its claim state between ticks, run through Python's tick. */
function pythonDir(root: string, name: string, plans: readonly PlanInput[]) {
  const dir = join(root, name);
  mkdirSync(join(dir, "plans"), { recursive: true });
  for (const plan of plans)
    writeFileSync(join(dir, "plans", `${plan.slug}.md`), planMarkdown(plan));
  writeFileSync(join(dir, "assets.yaml"), "preferences:\n  tick: {stall_minutes: 60}\n");
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: dir,
    XDG_DATA_HOME: join(dir, "d"),
    XDG_STATE_HOME: join(dir, "s"),
  };
  return (now: string, threads: unknown[], full: boolean): Run => {
    writeFileSync(join(dir, "snapshot.json"), JSON.stringify({ threads, listing: {} }));
    const args = [
      "-I",
      orch,
      "tick",
      "--plans-dir",
      join(dir, "plans"),
      "--snapshot",
      join(dir, "snapshot.json"),
    ];
    args.push("--assets", join(dir, "assets.yaml"), "--now", now, ...(full ? ["--full"] : []));
    const result = spawnSync("python3", args, { encoding: "utf8", env, cwd: dir });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const state = JSON.parse(
      readFileSync(join(dir, "plans", ".conversations.tick.json"), "utf8"),
    ) as Run;
    return { stdout: result.stdout, days: state.days, alerts: state.alerts };
  };
}

function aggregate(run: Run, now: string): AggregateTick {
  const lines = run.stdout.trimEnd().split("\n");
  const blocks = lines.flatMap((line) => {
    const match = block.exec(line);
    if (match === null) return [];
    return [match[3] === undefined ? `${match[1]} ${match[2]}` : `not open ${match[3]}`];
  });
  const action = lines.findLast((line) => line.startsWith("action: ")) ?? "";
  const summary = lines.find((line) => line.startsWith("conversations: ")) ?? "";
  return {
    now,
    summary,
    blocks,
    action: action.slice("action: ".length),
    days: run.days,
    alerts: run.alerts,
  };
}

function perPlan(fleet: FleetCase, root: string): PerPlanTick[] {
  const dirs = fleet.plans.map((plan) => ({
    plan,
    tick: pythonDir(root, `p-${plan.slug}`, [plan]),
  }));
  return fleet.ticks.map(({ now, threads }) => {
    const days: Record<string, string> = {};
    const alerts = new Set<string>();
    const parts: string[] = [];
    const refresh: string[] = [];
    const selfAssigned: string[] = [];
    for (const { plan, tick } of dirs) {
      const run = tick(now, threads, true);
      if (plan.slug === fleet.selfAssigned) {
        selfAssigned.push(...run.alerts.map((alert) => alert.classification));
        continue;
      }
      Object.assign(days, run.days);
      for (const alert of run.alerts) alerts.add(JSON.stringify(alert));
      const action = run.stdout
        .trimEnd()
        .split("\n")
        .findLast((line) => line.startsWith("action: "));
      const split = actionParts((action ?? "action: none").slice("action: ".length));
      parts.push(...split.parts);
      refresh.push(...split.refresh);
    }
    return {
      now,
      days: sortedDays(days),
      alerts: [...alerts].sort(),
      parts: [...new Set(parts)].sort(),
      refresh: [...new Set(refresh)].sort(),
      selfAssigned,
    };
  });
}

function live(repos: number): FleetRecording {
  const fleet = fleetCase(repos, SEED);
  const root = mkdtempSync(join(tmpdir(), "orch-fleet-parity-"));
  try {
    const others = fleet.plans.filter((plan) => plan.slug !== fleet.selfAssigned);
    const all = pythonDir(root, "all", others);
    return {
      repos,
      seed: SEED,
      perPlan: repos <= PER_PLAN_MAX ? perPlan(fleet, root) : null,
      aggregate: fleet.ticks.map(({ now, threads }) => aggregate(all(now, threads, false), now)),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

void test("recorded fleet parity fixtures match live Python ticks, per plan and across plans", () => {
  mkdirSync(recordings, { recursive: true });
  for (const repos of FLEET_SIZES) {
    const path = join(recordings, `fleet-${repos}.json`);
    const fresh = live(repos);
    if (process.env.AO_RECORD_SUPERVISION === "1") {
      writeFileSync(path, JSON.stringify(fresh) + "\n");
      continue;
    }
    const recorded = JSON.parse(readFileSync(path, "utf8")) as FleetRecording;
    assert.deepEqual(
      fresh,
      recorded,
      `fleet-${repos}: re-record with AO_RECORD_SUPERVISION=1 if intended`,
    );
  }
});
