// The declared gate exception D-908-observation-only: without Python, the engine answers a ledger
// with an unproven observation as Python answers that ledger without the row (#908).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  box,
  friction,
  unverified,
  type Call,
  type Python,
} from "../../src/slice-router/observation-box.test.ts";
import { EXCEPTION_ID, knownException, type Difference } from "./observation-exception.ts";

const orch = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const python: Python = (argv, cwd, env) => {
  const handed = { ...env, _AO_HANDED_OFF: "1" };
  const ran = spawnSync("python3", [orch, ...argv], { cwd, env: handed, encoding: "utf8" });
  return { exit: ran.status, stdout: ran.stdout, stderr: ran.stderr };
};

/** What differs between two runs of one call by itself: the clock and the keys minted from it. */
const VOLATILE = ["ts", "idempotency_key", "request_digest"];
function steady(call: Call | undefined): Call {
  assert.ok(call !== undefined);
  const rows = call.wrote.split("\n").filter((line) => line !== "");
  const wrote = rows.map((line) => {
    const entries = Object.entries(JSON.parse(line) as Record<string, unknown>);
    return JSON.stringify(entries.filter(([key]) => !VOLATILE.includes(key)));
  });
  return { ...call, wrote: wrote.join("\n") };
}

void test("the engine answers as Python does without the observation row", async (t) => {
  const { calls } = box(t);
  // At the cap Python holds on the row; under it, every call answers and three of them write.
  for (const rounds of [3, 2]) {
    const without = await calls(rounds, [], python);
    const held = await calls(rounds, [friction], python);
    const engine = await calls(rounds, [friction]);
    for (const name of Object.keys(without)) {
      const answer = steady(engine[name]);
      const counterfactual = steady(without[name]);
      assert.deepEqual(answer, counterfactual, `${name} at ${String(rounds)}`);
      if (rounds < 3) continue;
      assert.equal(held[name]?.exit, 3, name);
      const difference = { python: steady(held[name]), engine: answer, counterfactual };
      assert.ok(knownException({ ...difference, rows: [friction] }), name + held[name].stdout);
    }
    if (rounds === 2)
      assert.ok(Object.values(without).filter((call) => call.wrote !== "").length === 3);
  }
});

const hold =
  "action: hold review; inspect identity with orch.py correct-identity --repo-dir /r " +
  "--ledger /l --dry-run\n";
const call = (exit: number, stdout: string, wrote = ""): Call => ({
  exit,
  stdout,
  stderr: "",
  wrote,
});
const known: Difference = {
  python: call(3, hold),
  engine: call(0, "action: land now\n"),
  counterfactual: call(0, "action: land now\n"),
  rows: [friction],
};

void test("a difference is the exception only when every condition holds", () => {
  assert.ok(knownException(known));
  const others: Partial<Difference>[] = [
    { python: call(1, hold) },
    { python: call(3, "action: hold review; map the project\n") },
    { python: call(3, hold + "action: run orch.py review-round\n") },
    { python: { ...known.python, stderr: "error: x\n" } },
    { python: call(3, hold, "{}\n") },
    { rows: [] },
    { rows: [{ ...friction, waiver: "x" }] },
    { rows: [{ ...friction, event: "review-round", ref_identity: unverified }] },
    { engine: call(3, "action: land now\n") },
    { engine: call(0, "action: land now \n") },
    { engine: { ...known.engine, stderr: "x" } },
    { engine: call(0, "action: land now\n", "{}\n") },
  ];
  for (const other of others)
    assert.ok(!knownException({ ...known, ...other }), JSON.stringify(other));
});

void test("the exception is declared for the four gates", () => {
  const file = join(import.meta.dirname, "deliberate-diffs.json");
  const { gate_exceptions: entries } = JSON.parse(readFileSync(file, "utf8")) as {
    gate_exceptions: { id: string; ref: string; commands: string[] }[];
  };
  const entry = entries.find((each) => each.id === EXCEPTION_ID);
  assert.equal(entry?.ref, "#908");
  assert.deepEqual(entry.commands, ["select", "dispatch-check", "review-round", "land-check"]);
});
