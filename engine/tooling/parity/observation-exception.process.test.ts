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
import {
  EXCEPTION_ID,
  knownException,
  oracleLedger,
  type Difference,
} from "./observation-exception.ts";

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
  const { calls, ledger } = box(t);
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
      const rows = ledger(rounds, [friction]);
      const countable = oracleLedger(rows) as Row[];
      const oracle = steady((await calls(0, countable, python))[name]);
      assert.ok(knownException({ ...difference, oracle, rows }), name + oracle.stdout);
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
// omitted ones too. Python says that line over the ledger with those rows countable: the oracle.
const prior = (index: number): Row => ({
  ...friction,
  ref: target,
  ref_identity: proven,
  note: `prior ${String(index)}`,
  ts: "2026-12-25T10:00:00Z",
});
const omitted = (severity: string): Row => ({
  ...friction,
  severity,
  note: severity,
  ts: "2026-12-25T10:30:00Z",
});

const reminderLine = (text: string): string =>
  text.split("\n").find((line) => line.startsWith("advisory: retro due ")) ?? "";

for (const [before, without, exact] of [
  [2, "", "(4 new friction row(s), 1 P2, 1 P3)"],
  [3, "(3 new friction row(s))", "(5 new friction row(s), 1 P2, 1 P3)"],
] as const)
  void test(`land-check's reminder is the oracle's after ${String(before)} rows`, async (t) => {
    const { calls, ledger } = box(t);
    const priors = Array.from({ length: before }, (_, index) => prior(index));
    const extra = [...priors, omitted("P2"), omitted("P3")];
    const landCheck = async (rounds: number, rows: readonly Row[], run?: Python) =>
      steady((await calls(rounds, rows, run))["land-check"]);
    const rows = ledger(3, extra);
    const countable = oracleLedger(rows);
    assert.ok(countable !== undefined);
    const held = await landCheck(3, extra, python);
    const counterfactual = await landCheck(3, priors, python);
    const oracle = await landCheck(0, countable as Row[], python);
    const engine = await landCheck(3, extra);
    assert.equal(held.exit, 3, held.stdout);
    for (const run of [counterfactual, oracle, engine]) assert.equal(run.exit, 0, run.stdout);
    assert.ok(reminderLine(oracle.stdout).includes(exact), oracle.stdout);
    if (without === "") assert.equal(reminderLine(counterfactual.stdout), "");
    else assert.ok(reminderLine(counterfactual.stdout).includes(without), counterfactual.stdout);
    const difference = { python: held, engine, counterfactual, oracle, rows };
    assert.ok(knownException(difference), engine.stdout);
    const rows_ = String(before + 2);
    for (const [name, wrong] of [
      ["a lost P3 row", `(${String(before + 1)} new friction row(s), 1 P2)`],
      ["P2 turned into P0", `(${rows_} new friction row(s), 1 P0, 1 P3)`],
    ] as const) {
      const stdout = engine.stdout.replace(exact, wrong);
      assert.notEqual(stdout, engine.stdout);
      assert.ok(!knownException({ ...difference, engine: { ...engine, stdout } }), name);
    }
    assert.ok(!knownException({ ...difference, oracle: undefined }), "no oracle");
  });

const landing = hold.replace("hold review", "hold landing");
const due = (count: number, severities = "", repo = "demo", run = "orch.py retro-check"): string =>
  `advisory: retro due for ${repo} (${String(count)} new friction row(s)${severities}); run ${run}\n`;
const said = (...lines: readonly string[]): Call => call(0, lines.join("") + "action: land now\n");
const verified: Row = { ...friction, ref: target, ref_identity: proven };
const failure: Row = { ...friction, event: "failure" };

/** A difference of the reminder alone: two verified rows and one omitted friction row. */
const reminder = (
  without: Call,
  engine: Call,
  oracle: Call | undefined = engine,
  rows: readonly Row[] = [verified, verified, friction],
): Difference => ({
  python: call(3, landing),
  engine,
  counterfactual: without,
  oracle,
  rows,
});

void test("the retro reminder may differ only as the oracle says", () => {
  assert.ok(knownException(reminder(said(), said(due(3)))));
  assert.ok(knownException(reminder(said(due(3)), said(due(4, ", 1 P2")))));
  assert.ok(knownException(reminder(said(), said())));
  const rise = said(due(4, ", 1 P2"));
  const cases: Record<string, Difference> = {
    "a review hold": { ...reminder(said(due(3)), rise), python: call(3, hold) },
    "the counterfactual's line where the oracle says another": reminder(
      said(due(3)),
      said(due(3)),
      rise,
      [verified, verified, failure],
    ),
    "equal text and no oracle": {
      ...reminder(said(due(3)), said(due(3)), undefined, [verified, verified, failure]),
      oracle: undefined,
    },
    "no reminder from the engine": reminder(said(due(3)), said(), rise),
    "a reminder only the engine says": reminder(said(), said(due(3)), said()),
    "a reminder the engine lost": reminder(said(), said(), said(due(3))),
    "a smaller count": reminder(said(due(4)), said(due(3)), said(due(5))),
    "a lower severity": reminder(said(due(3, ", 1 P2")), said(due(4)), said(due(4, ", 1 P2"))),
    "another repository": reminder(said(due(3)), said(due(4, "", "other")), said(due(4))),
    "another command": reminder(
      said(due(3)),
      said(due(4, "", "demo", "orch.py retro-check -x")),
      said(due(4)),
    ),
    "another action": reminder(said(due(3)), call(0, due(4) + "action: queued\n")),
    "a held oracle": reminder(said(due(3)), rise, { ...rise, exit: 3 }),
    "a moved reminder": reminder(
      said("advisory: a\n", due(3)),
      said(due(4), "advisory: a\n"),
      said("advisory: a\n", due(4)),
    ),
    "two reminders": reminder(said(), said(due(3), due(3))),
    "the reminder last": reminder(
      call(0, "action: land now\n"),
      call(0, "action: land now\n" + due(3)),
    ),
    "the reminder alone": reminder(call(0, ""), call(0, due(3))),
    "no final newline": reminder(said(), call(0, due(3) + "action: land now")),
    "no verified row to take the identity from": reminder(said(), said(due(3)), said(due(3)), [
      friction,
    ]),
    "two identities for the item": reminder(said(), said(due(3)), said(due(3)), [
      verified,
      { ...verified, ref_identity: { ...proven, repo_path: "org/other" } },
      friction,
    ]),
  };
  for (const [name, difference] of Object.entries(cases))
    assert.ok(!knownException(difference), name);
});

void test("the oracle's ledger verifies the omitted friction rows and keeps every position", () => {
  assert.deepEqual(oracleLedger([verified, friction, failure]), [
    verified,
    { ...friction, ref: target, ref_identity: proven },
    { event: "quota-sample" },
  ]);
  assert.equal(oracleLedger([friction]), undefined);
  assert.equal(oracleLedger([{ ...verified, repo: "other" }, friction]), undefined);
});

// Cases the oracle cannot reproduce exactly: the engine answers as such an oracle would, and the
// difference is still not the exception.
const held: Row = { ...verified, severity: "P2" };
const reservation: Row = { event: "filing", repo: "demo", ref: target, rows: [1] };
const asMap = (row: Row): Map<string, unknown> =>
  new Map(
    Object.entries(row).map(([key, value]) => [
      key,
      key === "ref_identity" ? new Map(Object.entries(value as Row)) : value,
    ]),
  );
const unreproduced: Record<string, { rows: readonly unknown[]; without: number; says: number }> = {
  "an omitted release of a reservation": {
    rows: [
      held,
      held,
      held,
      friction,
      { ...reservation, ref_identity: proven },
      { ...friction, event: "filing", rows: [1], released: true },
    ],
    without: 3,
    says: 3,
  },
  "an omitted active reservation": {
    rows: [held, held, held, friction, { ...friction, ...reservation, ref: "#7" }],
    without: 3,
    says: 4,
  },
  "an omitted filing alone": {
    rows: [held, held, held, { ...friction, ...reservation, ref: "#7" }],
    without: 3,
    says: 3,
  },
  "rows read as maps": {
    rows: [held, held, held, omitted("P2")].map(asMap),
    without: 3,
    says: 3,
  },
  "a plain row holding a map": {
    rows: [held, held, held, { ...friction, ref_identity: asMap(friction).get("ref_identity") }],
    without: 3,
    says: 3,
  },
  "a map among rows the oracle copies": {
    rows: [verified, asMap(verified), friction],
    without: 3,
    says: 4,
  },
};
for (const [name, { rows, without, says }] of Object.entries(unreproduced))
  void test(`no oracle reproduces ${name}`, () => {
    const engine = said(due(says));
    const difference = { python: call(3, landing), counterfactual: said(due(without)), rows };
    assert.equal(oracleLedger(rows), undefined);
    assert.ok(!knownException({ ...difference, engine, oracle: engine }));
    assert.ok(!knownException({ ...difference, engine }));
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

for (const rounds of [2, 3] as const)
  void test(`named repair calls at ${rounds} rounds keep the row-free answer except dispatch`, async (t) => {
    const { calls } = box(t, "named");
    const without = await calls(rounds, [], python);
    const actual = await calls(rounds, [friction]);
    for (const name of ["land-check", "review-round"])
      assert.deepEqual(steady(actual[name]), steady(without[name]), name);
    const dispatch = actual["dispatch-check"];
    assert.equal(dispatch?.exit, 1, JSON.stringify(dispatch));
    assert.match(dispatch.stderr, /not ported/u);
    assert.equal(dispatch.wrote, "");
  });

void test("named expected final review cannot claim the slot beside an identity doubt", async (t) => {
  const { calls, cap } = box(t, "named-final");
  const decision = { ...cap, ref_identity: proven, cycle: "c".repeat(32) };
  const rows = [decision, friction];
  const clean = (await calls(3, [decision]))["dispatch-check"];
  assert.equal(clean?.exit, 0, JSON.stringify(clean));
  const pythonHold = (await calls(3, rows, python))["dispatch-check"];
  assert.equal(pythonHold?.exit, 3, JSON.stringify(pythonHold));
  const actual = (await calls(3, rows))["dispatch-check"];
  assert.equal(actual?.exit, 1, JSON.stringify(actual));
  assert.match(actual.stderr, /not ported/u);
  assert.equal(actual.wrote, "");
});
