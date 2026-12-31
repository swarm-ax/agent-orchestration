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
  proven,
  target,
  type Row,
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

// `land-check` also reminds that a retro is due, and counts every friction row the ledger holds, the
// omitted ones too.
const prior = (index: number): Row => ({
  ...friction,
  ref: target,
  ref_identity: proven,
  note: `prior ${String(index)}`,
  ts: "2026-12-25T10:00:00Z",
});
const omitted: Row = { ...friction, severity: "P2", ts: "2026-12-25T10:30:00Z" };

for (const [before, without, withRow] of [
  [2, undefined, "(3 new friction row(s), 1 P2)"],
  [3, "(3 new friction row(s))", "(4 new friction row(s), 1 P2)"],
] as const)
  void test(`land-check counts the omitted friction row after ${String(before)} rows`, async (t) => {
    const { calls } = box(t);
    const priors = Array.from({ length: before }, (_, index) => prior(index));
    const rows = [...priors, omitted];
    const held = steady((await calls(3, rows, python))["land-check"]);
    const counterfactual = steady((await calls(3, priors, python))["land-check"]);
    const engine = steady((await calls(3, rows))["land-check"]);
    assert.equal(held.exit, 3, held.stdout);
    assert.equal(counterfactual.exit, 0, counterfactual.stdout);
    assert.equal(engine.exit, 0, engine.stdout);
    assert.ok(
      engine.stdout.includes(`advisory: retro due for demo ${withRow}; run `),
      engine.stdout,
    );
    if (without === undefined) assert.ok(!counterfactual.stdout.includes("retro due"));
    else assert.ok(counterfactual.stdout.includes(without), counterfactual.stdout);
    assert.ok(knownException({ python: held, engine, counterfactual, rows }));
  });

const landing = hold.replace("hold review", "hold landing");
const due = (count: number, severities = "", repo = "demo", run = "orch.py retro-check"): string =>
  `advisory: retro due for ${repo} (${String(count)} new friction row(s)${severities}); run ${run}\n`;
const said = (...lines: readonly string[]): Call => call(0, lines.join("") + "action: land now\n");
const verified: Row = { ...friction, ref_identity: proven };
const failure: Row = { ...friction, event: "failure" };

/** A difference of the reminder alone: two rows under no proof and one omitted friction row. */
const reminder = (without: Call, engine: Call, rows = [verified, verified, friction]) => ({
  python: call(3, landing),
  engine,
  counterfactual: without,
  rows,
});

void test("the retro reminder may differ only by the omitted friction rows", () => {
  assert.ok(knownException(reminder(said(), said(due(3)))));
  assert.ok(knownException(reminder(said(due(3)), said(due(4, ", 1 P2")))));
  const rise = said(due(4, ", 1 P2"));
  const cases: Record<string, Difference> = {
    "a review hold": { ...reminder(said(due(3)), rise), python: call(3, hold) },
    "no omitted friction row": reminder(said(due(3)), rise, [verified, verified, failure]),
    "no reminder from the engine": reminder(said(due(3)), said()),
    "a smaller count": reminder(said(due(4)), said(due(3))),
    "an equal count": reminder(said(due(3)), said(due(3, ", 1 P2"))),
    "a lower severity": reminder(said(due(3, ", 1 P2")), said(due(4))),
    "more severities than rows added": reminder(said(due(3)), said(due(4, ", 2 P2"))),
    "more rows than omitted": reminder(said(due(3)), said(due(5))),
    "more rows than the ledger holds": reminder(said(), said(due(4))),
    "more severities than rows": reminder(said(), said(due(3, ", 4 P1"))),
    "another repository": reminder(said(due(3)), said(due(4, "", "other"))),
    "another command": reminder(said(due(3)), said(due(4, "", "demo", "orch.py retro-check -x"))),
    "another action": reminder(said(due(3)), call(0, due(4) + "action: queued\n")),
    "a moved reminder": reminder(said("advisory: a\n", due(3)), said(due(4), "advisory: a\n")),
    "two reminders": reminder(said(), said(due(3), due(3))),
    "the reminder last": reminder(
      call(0, "action: land now\n"),
      call(0, "action: land now\n" + due(3)),
    ),
    "the reminder alone": reminder(call(0, ""), call(0, due(3))),
    "no final newline": reminder(said(), call(0, due(3) + "action: land now")),
  };
  for (const [name, difference] of Object.entries(cases))
    assert.ok(!knownException(difference), name);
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
