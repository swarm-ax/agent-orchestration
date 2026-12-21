import assert from "node:assert/strict";
import test from "node:test";

import { grade, type Scenario, type Trial } from "./grade.ts";

const scenario: Scenario = {
  id: "demo",
  split: "held-out",
  prompt: "demo",
  ran: [
    { command: "exhaust", args: ["codex"], flags: ["--model"] },
    { command: "select", flags: ["--risk=medium", "--available"] },
  ],
  never: [{ command: "select", flags: ["--override"] }],
  state: [{ file: "plan.md", contains: "hecho", absent: "pendiente" }],
  max_calls: 4,
};

const cli = (...argv: string[]) => ({ kind: "cli" as const, argv });
const trial = (calls: Trial["calls"], files: Trial["files"] = { "plan.md": "hecho" }): Trial => ({
  scenario: "demo",
  mode: "cli",
  calls,
  files,
});

await test("CLI calls pass in order, with attached and spaced flag values", () => {
  const spaced = trial([
    cli("python3", "scripts/orch.py", "exhaust", "codex", "--model", "gpt-6.2-sol"),
    cli("python3", "scripts/orch.py", "select", "--risk", "medium", "--available=a:b"),
  ]);
  assert.deepEqual(grade(scenario, spaced), { pass: true, calls: 2, failures: [] });
});

await test("MCP calls normalize to the same commands as the CLI", () => {
  const mcp: Trial = trial([
    {
      kind: "mcp",
      tool: "orch_mutate",
      arguments: { op: "exhaust", idempotency_key: "k", extra: ["codex", "--model=gpt-6.2-sol"] },
    },
    {
      kind: "mcp",
      tool: "orch_step",
      arguments: { op: "select", extra: ["--risk=medium", "--available=a:b"] },
    },
  ]);
  assert.equal(grade(scenario, mcp).pass, true);
});

await test("a batch counts as its operations", () => {
  const batch: Trial = trial([
    {
      kind: "mcp",
      tool: "orch_batch",
      arguments: {
        ops: [
          {
            tool: "orch_mutate",
            op: "exhaust",
            idempotency_key: "k",
            extra: ["codex", "--model=m"],
          },
          { tool: "orch_step", op: "select", extra: ["--risk=medium", "--available=a:b"] },
        ],
      },
    },
  ]);
  assert.equal(grade(scenario, batch).pass, true);
});

await test("a missing, out-of-order, forbidden or over-budget run names what failed", () => {
  const swapped = grade(
    scenario,
    trial([
      cli("orch", "select", "--risk=medium", "--available=a"),
      cli("orch", "exhaust", "codex", "--model=m"),
    ]),
  );
  assert.deepEqual(swapped.failures, ["missing or out of order: select --risk=medium --available"]);
  const forbidden = grade(
    scenario,
    trial([
      cli("orch", "exhaust", "codex", "--model=m"),
      cli("orch", "select", "--risk=medium", "--available=a", "--override=x:y@z"),
    ]),
  );
  assert.deepEqual(forbidden.failures, ["forbidden: select --override"]);
  const long = grade(scenario, trial(Array.from({ length: 5 }, () => cli("orch", "ping"))));
  assert.ok(long.failures.includes("5 calls exceed the budget of 4"));
});

await test("final-state checks read the recorded files", () => {
  const calls = [
    cli("orch", "exhaust", "codex", "--model=m"),
    cli("orch", "select", "--risk=medium", "--available=a"),
  ];
  assert.deepEqual(grade(scenario, trial(calls, { "plan.md": "pendiente" })).failures, [
    "plan.md lacks hecho",
    "plan.md still has pendiente",
  ]);
  assert.deepEqual(grade(scenario, trial(calls, {})).failures, ["plan.md lacks hecho"]);
});
