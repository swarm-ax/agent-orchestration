// #1716 end to end: a finding recorded under the PR's linked issue holds the PR's landing even after
// a clean PR round; the hold prints the command that resolves it. That command, run through Python's
// argparse and the TypeScript round, records a PR round whose --resolves names the issue's finding
// run: the round's evidence check accepts it over the PR's and the issue's rounds in ledger order and
// refuses it over the PR's alone. Over the new ledger the verdict holds nothing, so the PR lands.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { temp } from "../landing/forge/merged-lineage-harness.process.test.ts";
import { checkResolutions, holdAction, linkedFindings, linkedRows } from "./entry.ts";
import type { Recorded, Row, TailHooks } from "./entry.ts";
import { independence } from "./lineage-findings-cases.test.ts";
import {
  ledgerRows,
  namespaces,
  pr,
  ranged,
  run,
  stateOf,
} from "./round-e2e-harness.process.test.ts";

const PR = "v1";
const ISSUE = "issue-5";
const OPTIONS = { max_rounds: 3, stop_on_regression: false, after_cap_blocking: [] };
/** The PR's and the issue's rounds of the ledger, each under its ref, at its ledger position. */
function recorded(path: string) {
  const all: Recorded[] = ledgerRows(path)
    .map((row, at) => ({ at, ref: String(row.ref), row }))
    .filter(({ ref }) => ref === PR || ref === ISSUE);
  return {
    pr: all.filter(({ ref }) => ref === PR),
    issues: all.filter(({ ref }) => ref === ISSUE),
  };
}
/** The fix port: the PR's review-round with each run it resolves. */
const fix = (runs: readonly string[]) =>
  `review-round --ref ${PR} --run-id "$REVIEW_RUN_ID" ${runs.map((id) => `--resolves ${id}`).join(" ")}`;
/** `--resolves` over `rows` (the turn last), as the evidence check runs it; `undefined` accepts. */
function resolving(rows: () => readonly Row[]): TailHooks["evidence"] {
  return (effective, turn) => {
    const runs = Array.isArray(turn.record.resolves) ? turn.record.resolves.map(String) : [];
    if (runs.length === 0) return undefined;
    const earlier = rows();
    const retry = () => "orch.py review-round";
    const check = checkResolutions(effective, earlier.length + 1, OPTIONS, runs, earlier, retry);
    return check.kind === "invalid" ? check.message : undefined;
  };
}

void test("an issue's finding holds the PR; the printed command, run by the TypeScript round, resolves it and the PR lands (#1716)", () => {
  const { cwd, base, head } = pr("linked-e2e");
  const finding = [
    "--ref",
    ISSUE,
    "--run-id",
    "r1",
    "--result",
    "findings",
    "--finding-class",
    "security=1",
  ];
  const clean = ["--ref", PR, "--run-id", "r2", "--result", "clean"];
  const [onIssue, onPr] = namespaces(cwd, [
    [...finding, ...ranged(base, head)],
    [...clean, ...ranged(base, head)],
  ]) as [Row, Row];
  const ledger = join(temp, "linked-e2e.jsonl");
  writeFileSync(ledger, "");
  const range = { cwd, base, head };
  assert.equal(run({ ...onIssue, ledger }, stateOf("r", ISSUE), range).rc, 0);
  assert.equal(run({ ...onPr, ledger }, stateOf("r", PR), range).rc, 0);
  const landing = { base, head };
  const verdict = () =>
    linkedFindings({
      ...recorded(ledger),
      landing,
      options: OPTIONS,
      independence: independence(),
    });
  const held = verdict();
  assert.deepEqual(held.holds, [{ ref: ISSUE, run: "r1", base, head }]);
  const action = holdAction(held, fix);
  assert.ok(action !== undefined);
  assert.deepEqual(action.lines, [`review findings: r1 on ${ISSUE} at ${base}..${head}`]);
  const prefix = "hold landing; resolve the findings with ";
  assert.ok(action.action.startsWith(prefix), action.action);
  // The printed command, with the review's own run ID, result and range.
  const printed = action.action.slice(prefix.length).replace('"$REVIEW_RUN_ID"', "r3");
  const [command, ...argv] = printed.split(" ");
  assert.equal(command, "review-round");
  const [resolve] = namespaces(cwd, [[...argv, "--result", "clean", ...ranged(base, head)]]) as [
    Row,
  ];
  const before = ledgerRows(ledger);
  // Over the PR's rounds alone the issue's run is no earlier finding: the round refuses and records nothing.
  const prOnly = () => recorded(ledger).pr.map(({ row }) => row);
  const refused = run({ ...resolve, ledger }, stateOf("r", PR), {
    ...range,
    evidence: resolving(prOnly),
  });
  assert.equal(refused.rc, 1);
  const refusal = "--resolves r1 requires an earlier findings run for this item";
  assert.ok(refused.out.join("\n").includes(refusal), refused.out.join("\n"));
  assert.deepEqual(ledgerRows(ledger), before);
  // Over the PR's and the issue's rounds in ledger order it accepts, and records the resolution.
  const linked = () => {
    const { pr: rows, issues } = recorded(ledger);
    return linkedRows(rows, issues).map(({ row }) => row);
  };
  const accepted = run({ ...resolve, ledger }, stateOf("r", PR), {
    ...range,
    evidence: resolving(linked),
  });
  assert.equal(accepted.rc, 0, accepted.out.join("\n"));
  assert.deepEqual(ledgerRows(ledger).at(-1)?.resolves, ["r1"]);
  const landed = verdict();
  assert.deepEqual([landed.holds, landed.ignored], [[], []]);
  assert.equal(holdAction(landed, fix), undefined);
});
