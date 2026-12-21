// Parity replay: the TS evaluator must reproduce the recorded Python tick results
// (parity.process.test.ts keeps the recordings in step with live Python).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { evaluate } from "./entry.ts";
import type { ConversationRow, Evaluation, EvaluatorInput, PlanInput } from "./entry.ts";

interface Recorded {
  summary: string;
  blocks: string[];
  action: string;
  days: Record<string, string>;
  alerts: unknown[];
}

interface Scenario {
  plans: PlanInput[];
  stall: EvaluatorInput["stall"];
  ticks: {
    now: string;
    threads?: ConversationRow[];
    listing?: EvaluatorInput["listing"];
    mine?: string;
    full?: boolean;
    python: Recorded;
  }[];
}

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));

function scenarios(): [string, Scenario][] {
  return readdirSync(fixtures)
    .filter((name) => name.endsWith(".json"))
    .map((name) => [name, JSON.parse(readFileSync(join(fixtures, name), "utf8")) as Scenario]);
}

function summary(evaluation: Evaluation): string {
  const counts = new Map<string, number>();
  for (const row of evaluation.observations) {
    counts.set(row.classification, (counts.get(row.classification) ?? 0) + 1);
  }
  if (counts.size === 0) return "conversations: no in-progress items";
  const parts = [...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([kind, n]) => `${n} ${kind}`);
  return "conversations: " + parts.join(", ");
}

function rendered(evaluation: Evaluation): Recorded {
  return {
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

function replay(
  scenario: Scenario,
  check: (step: Scenario["ticks"][number], result: Evaluation) => void,
) {
  let threads: ConversationRow[] = [];
  let claimed: Record<string, string> = {};
  for (const step of scenario.ticks) {
    threads = step.threads ?? threads;
    const result = evaluate({
      now: step.now,
      day: step.now.slice(0, 10),
      plans: scenario.plans,
      threads,
      listing: step.listing ?? {},
      claimed,
      mine: step.mine ?? null,
      full: step.full === true,
      stall: scenario.stall,
    });
    claimed = result.days;
    check(step, result);
  }
}

void test("the evaluator replays every recorded Python tick with zero diff", () => {
  const all = scenarios();
  assert.ok(all.length >= 4);
  for (const [name, scenario] of all) {
    replay(scenario, (step, result) => {
      assert.deepEqual(rendered(result), step.python, `${name} at ${step.now}`);
      const pythonWakes = step.python.blocks.length > 0 || step.python.action !== "none";
      assert.equal(result.wake, pythonWakes, `${name} wake at ${step.now}`);
    });
  }
});

void test("quiet replayed hours cause zero wakes", () => {
  const [, scenario] = scenarios().find(([name]) => name === "quiet-hour.json") ?? [];
  assert.ok(scenario);
  const wakes: string[] = [];
  replay(scenario, (step, result) => {
    if (result.wake) wakes.push(step.now);
  });
  // The first claim, the 11:05 completion and the next day's re-claim; 25 quiet ticks wake nothing.
  assert.deepEqual(wakes, ["2026-11-20T10:00:00Z", "2026-11-20T11:05:00Z", "2026-11-21T00:00:30Z"]);
  assert.equal(scenario.ticks.length - wakes.length, 25);
});
