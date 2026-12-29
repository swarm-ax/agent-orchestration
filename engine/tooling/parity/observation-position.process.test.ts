// The retro reminder of D-908-observation-only depends on row positions: a filing reserves rows, and a
// retro defers rows, by line number. Omitting any row moves them, so only the oracle, which keeps
// every position, says what `land-check` prints (#3382).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  box,
  friction,
  proven,
  target,
  type Call,
  type Python,
  type Row,
} from "../../src/slice-router/observation-box.test.ts";
import { knownException, oracleLedger } from "./observation-exception.ts";

const orch = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const python: Python = (argv, cwd, env) => {
  const handed = { ...env, _AO_HANDED_OFF: "1" };
  const ran = spawnSync("python3", [orch, ...argv], { cwd, env: handed, encoding: "utf8" });
  return { exit: ran.status, stdout: ran.stdout, stderr: ran.stderr };
};

const at = (minute: number): string => `2026-12-25T10:${String(minute).padStart(2, "0")}:00Z`;
const counted = (severity: string, extra: Row = {}): Row => ({
  ...friction,
  ref: target,
  ref_identity: proven,
  severity,
  ts: at(0),
  ...extra,
});
const omitted = (event: string, extra: Row = {}): Row => ({ ...friction, event, ...extra });
const filing = (rows: readonly number[], extra: Row = {}): Row => ({
  event: "filing",
  repo: "demo",
  ref: target,
  ref_identity: proven,
  issue: "github.com/org/demo#9",
  rows,
  ts: at(1),
  ...extra,
});
const retro = (phase: string, extra: Row = {}): Row => ({
  event: "retro",
  repo: "demo",
  phase,
  claim: "one",
  ts: at(phase === "start" ? 2 : 3),
  ...extra,
});
const four = [counted("P2"), counted("P2"), counted("P2"), counted("P3")];

const line = (call: Call): string =>
  call.stdout.split("\n").find((each) => each.startsWith("advisory: retro due ")) ?? "";

/** `land-check` over three rounds, lines 1 to 3, and then `extra`. */
async function answers(t: TestContext, extra: readonly Row[]) {
  const { calls, ledger } = box(t);
  const landCheck = async (rounds: number, rows: readonly Row[], run?: Python): Promise<Call> => {
    const answered = (await calls(rounds, rows, run))["land-check"];
    assert.ok(answered !== undefined);
    return answered;
  };
  const rows = ledger(3, extra);
  const countable = oracleLedger(rows) as Row[] | undefined;
  assert.ok(countable !== undefined);
  assert.equal(countable.length, rows.length);
  const difference = {
    python: await landCheck(3, extra, python),
    engine: await landCheck(3, extra),
    counterfactual: await landCheck(
      3,
      extra.filter((row) => row.ref !== "#7"),
      python,
    ),
    oracle: await landCheck(0, countable, python),
    rows,
  };
  assert.equal(difference.python.exit, 3, difference.python.stdout);
  return difference;
}

/** The engine's answer is the exception; the counterfactual's, where its line differs, is not. */
async function judged(t: TestContext, extra: readonly Row[]) {
  const difference = await answers(t, extra);
  const { engine, counterfactual, oracle } = difference;
  assert.equal(engine.stdout, oracle.stdout);
  assert.ok(knownException(difference), engine.stdout);
  if (line(counterfactual) !== line(engine))
    assert.ok(
      !knownException({ ...difference, engine: { ...engine, stdout: counterfactual.stdout } }),
      line(counterfactual),
    );
  return { oracle: line(oracle), counterfactual: line(counterfactual) };
}

for (const [reserved, says, misled] of [
  [7, "2 P2, 1 P3", "3 P2"],
  [8, "3 P2", "3 P2, 1 P3"],
] as const)
  void test(`an omitted failure before a reservation of line ${String(reserved)}`, async (t) => {
    const lines = await judged(t, [omitted("failure"), ...four, filing([reserved])]);
    assert.ok(lines.oracle.includes(`, ${says})`), lines.oracle);
    assert.ok(lines.counterfactual.includes(`, ${misled})`), lines.counterfactual);
  });

const probes: Record<string, readonly Row[]> = {
  "a reminder only the counterfactual says, its reservation missing": [
    omitted("failure"),
    counted("P3"),
    counted("P3"),
    counted("P3"),
    filing([7]),
  ],
  "a released reservation after omitted rows": [
    omitted("report"),
    ...four,
    filing([7]),
    filing([7], { released: true }),
  ],
  "a retro that deferred lines after an omitted row": [
    omitted("board-nudge"),
    ...four,
    retro("start"),
    retro("done", { deferred: [5, 8] }),
    counted("P1"),
  ],
  "an omitted friction row on each side of a retro": [
    omitted("friction", { severity: "P0", ts: at(0) }),
    ...four,
    retro("start"),
    retro("done", { deferred: [4, 7] }),
    omitted("friction", { severity: "P3", ts: at(4) }),
    counted("P2"),
  ],
  "a reservation of an omitted friction row's line": [
    counted("P2"),
    omitted("friction", { severity: "P2", ts: at(0) }),
    counted("P2"),
    counted("P3"),
    filing([5]),
  ],
  "every other observation event omitted between counted rows": [
    ...["stalled-tick", "runtime-evidence", "retro-upstream"].flatMap((event, index) => [
      omitted(event),
      counted(`P${String(index)}`),
    ]),
    filing([5, 9]),
  ],
  "a signed omitted friction row, which no retro counts": [
    omitted("friction", { severity: "P0", signature: "s", ts: at(0) }),
    ...four,
    filing([6]),
  ],
};
for (const [name, extra] of Object.entries(probes))
  void test(`the oracle holds against ${name}`, async (t) => {
    await judged(t, extra);
  });
