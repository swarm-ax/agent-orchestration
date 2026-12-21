import assert from "node:assert/strict";
import test from "node:test";

import type { Scenario } from "./grade.ts";
import { runEvals, type Agent, type Mode, type Report } from "./run.ts";

const scenarios: Scenario[] = [
  { id: "a", split: "held-out", prompt: "pa", ran: [{ command: "select" }], max_calls: 2 },
  { id: "b", split: "held-out", prompt: "pb", ran: [{ command: "probe" }], max_calls: 2 },
];

function modeOf(report: Report, mode: Mode) {
  const found = report.modes[mode];
  assert.ok(found);
  return found;
}

const agent: Agent = (request) =>
  Promise.resolve({
    scenario: request.scenario,
    mode: request.mode,
    tokens: 10,
    calls:
      request.mode === "cli"
        ? [{ kind: "cli", argv: ["orch", request.scenario === "a" ? "select" : "history"] }]
        : [{ kind: "mcp", tool: "orch_query", arguments: { op: "board" } }],
  });

await test("every scenario runs k trials per mode and is graded by its own expectations", async () => {
  const report = await runEvals({ scenarios, agent, modes: ["cli", "mcp"], k: 3, model: "m" });
  assert.equal(report.trials, 12);
  assert.deepEqual(modeOf(report, "cli").outcomes, [
    { scenario: "a", passed: 3, trials: 3 },
    { scenario: "b", passed: 0, trials: 3 },
  ]);
  assert.deepEqual(modeOf(report, "cli").failures, { b: ["missing or out of order: probe"] });
  assert.equal(modeOf(report, "mcp").tokens, 60);
  assert.equal(modeOf(report, "mcp").calls, 6);
});

await test("the request carries the scenario prompt, mode, trial number and model", async () => {
  const seen: unknown[] = [];
  await runEvals({
    scenarios: scenarios.slice(0, 1),
    agent: (request) => {
      seen.push(request);
      return agent(request);
    },
    modes: ["mcp"],
    k: 2,
    model: "p:m@low",
  });
  assert.deepEqual(seen, [
    { scenario: "a", mode: "mcp", prompt: "pa", trial: 1, model: "p:m@low" },
    { scenario: "a", mode: "mcp", prompt: "pa", trial: 2, model: "p:m@low" },
  ]);
});

await test("a trial whose calls do not match the requested mode is rejected, never graded", async () => {
  const wrongMode: Agent = (request) =>
    Promise.resolve({
      scenario: request.scenario,
      mode: request.mode,
      calls: [{ kind: "cli", argv: ["orch", "select"] }],
    });
  await assert.rejects(
    runEvals({ scenarios, agent: wrongMode, modes: ["mcp"], k: 1 }),
    (error: unknown) => error instanceof Error && error.message.startsWith("action: "),
  );
});
