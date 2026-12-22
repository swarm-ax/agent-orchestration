// Fleet replay (#615 S3d): the TS evaluator over the whole seeded fleet must reproduce the Python
// recordings in fixtures/fleet/ (fleet-parity.process.test.ts keeps them live) without Python.
// - Per plan: one `full` evaluation over every plan, projected onto the plans Python ran alone.
// - All plans: Python's default caps, the #498 plan left out.
// - #498: the TS evaluator calls the owner's own finished thread `self-assigned` where Python says
//   `finished-unreported`, the one intended difference.
// Also: input order never changes the result, and a rerun at the same instant keeps every claim
// and routes no block twice. With `full` it routes nothing; under the default caps it routes the
// blocks the first run held back, as Python's tick does (supervisor-parity.process.test.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import fc from "fast-check";

import { claimKey, evaluate } from "./entry.ts";
import type { Evaluation, EvaluatorInput, PlanInput } from "./entry.ts";
import {
  FLEET_SIZES,
  actionParts,
  fleetCase,
  sortedDays,
  type AggregateTick,
  type FleetCase,
  type FleetRecording,
  type PerPlanTick,
} from "./fixtures/fleet.ts";

const recorded = (repos: number) =>
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`./fixtures/fleet/fleet-${repos}.json`, import.meta.url)),
      "utf8",
    ),
  ) as FleetRecording;

function run(fleet: FleetCase, plans: readonly PlanInput[], full: boolean) {
  let claimed: Record<string, string> = {};
  return fleet.ticks.map(({ now, threads }) => {
    const input: EvaluatorInput = {
      now,
      day: now.slice(0, 10),
      plans,
      threads,
      listing: {},
      claimed,
      full,
      stall: fleet.stall,
    };
    const result = evaluate(input);
    claimed = result.days;
    return { input, result };
  });
}

function summary(evaluation: Evaluation): string {
  const counts = new Map<string, number>();
  for (const row of evaluation.observations)
    counts.set(row.classification, (counts.get(row.classification) ?? 0) + 1);
  if (counts.size === 0) return "conversations: no in-progress items";
  const parts = [...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([kind, n]) => `${n} ${kind}`);
  return "conversations: " + parts.join(", ");
}

function aggregate(now: string, evaluation: Evaluation): AggregateTick {
  return {
    now,
    summary: summary(evaluation),
    blocks: evaluation.selected.map(({ assignments: [first] }) =>
      first?.classification === "not open"
        ? `not open ${first.plan}/${first.item}`
        : `${first?.classification} ${first?.plan}/${first?.item}`,
    ),
    action: evaluation.decisions.join("; ") || "none",
    days: evaluation.days,
    alerts: evaluation.alerts,
  };
}

/** The `full` evaluation of every plan, restricted to the plans Python ran alone. */
function projected(fleet: FleetCase, now: string, evaluation: Evaluation): PerPlanTick {
  const own = (plan: string) => plan === fleet.selfAssigned;
  const theirs = new Set(evaluation.alerts.filter((a) => own(a.plan)).map(claimKey));
  const ours = new Set(evaluation.alerts.filter((a) => !own(a.plan)).map(claimKey));
  const days = Object.fromEntries(
    Object.entries(evaluation.days).filter(([key]) => ours.has(key) || !theirs.has(key)),
  );
  const decisions = evaluation.decisions.filter((part) => !part.startsWith("reconcile "));
  const routed = evaluation.selected.some((block) => !own(block.assignments[0]?.plan ?? ""));
  const { parts, refresh } = actionParts(decisions.join("; ") || "none");
  return {
    now,
    days: sortedDays(days),
    alerts: evaluation.alerts
      .filter((alert) => !own(alert.plan))
      .map((alert) => JSON.stringify(alert))
      .sort(),
    parts: parts.filter((part) => routed || part !== "route the listed blocks"),
    refresh,
    selfAssigned: evaluation.alerts.filter((a) => own(a.plan)).map(() => "finished-unreported"),
  };
}

void test("per plan: one full evaluation of the fleet matches each plan's own Python tick", () => {
  for (const repos of FLEET_SIZES) {
    const recording = recorded(repos);
    if (recording.perPlan === null) continue;
    const fleet = fleetCase(repos, recording.seed);
    const live = run(fleet, fleet.plans, true).map(({ input, result }) =>
      projected(fleet, input.now, result),
    );
    assert.deepEqual(live, recording.perPlan, `fleet-${repos}`);
  }
});

void test("all plans: Python's default caps give the same blocks, claims and action", () => {
  for (const repos of FLEET_SIZES) {
    const recording = recorded(repos);
    const fleet = fleetCase(repos, recording.seed);
    const others = fleet.plans.filter((plan) => plan.slug !== fleet.selfAssigned);
    const live = run(fleet, others, false).map(({ input, result }) => aggregate(input.now, result));
    assert.deepEqual(live, recording.aggregate, `fleet-${repos}`);
  }
});

void test("#498: the owner's own finished thread is self-assigned here and finished-unreported in Python", () => {
  const recording = recorded(30);
  const fleet = fleetCase(30, recording.seed);
  const kinds = run(fleet, fleet.plans, true).map(({ result }) =>
    result.alerts.filter((a) => a.plan === fleet.selfAssigned).map((a) => a.classification),
  );
  assert.ok(kinds.every((tick) => tick.length === 1 && tick[0] === "self-assigned"));
  const python = recording.perPlan ?? [];
  assert.ok(python.length > 0);
  assert.ok(python.every((tick) => tick.selfAssigned.join() === "finished-unreported"));
});

void test("plan order never changes the evaluation; a rerun at the same instant routes no block twice", () => {
  const fleet = fleetCase(30);
  const runs = run(fleet, fleet.plans, false);
  fc.assert(
    fc.property(fc.integer({ min: 0, max: runs.length - 1 }), fc.boolean(), (step, full) => {
      const picked = runs[step];
      assert.ok(picked !== undefined);
      const { input } = picked;
      const base = evaluate({ ...input, full });
      const shuffled = evaluate({ ...input, full, plans: [...input.plans].reverse() });
      assert.deepEqual(shuffled, base);
      const rerun = evaluate({ ...input, full, claimed: base.days });
      const routed = new Set(base.selected.map((block) => block.key));
      assert.ok(rerun.selected.every((block) => !routed.has(block.key)));
      assert.deepEqual({ ...rerun.days, ...base.days }, rerun.days);
      if (full === true) assert.deepEqual([rerun.selected.length, rerun.days], [0, base.days]);
    }),
    { numRuns: 20, seed: 615 },
  );
});
