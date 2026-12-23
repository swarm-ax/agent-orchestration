// #1716 end to end: a finding recorded under the PR's linked issue holds the PR's landing even after
// a clean PR round; the hold prints the command that resolves it. That command, run through Python's
// argparse and the TypeScript round, records a PR round whose --resolves names the issue's finding
// run. The round's evidence check is `linkedResolutions` with Python's real range check
// (`_validate_resolution_ranges`) as its port: over the PR's rounds alone it refuses the issue's run,
// and a review of the tip refuses a finding of an earlier head, which stays held (#1729 r1 F3). A
// review of the finding's own range resolves it, and over the new ledger the PR lands. An issue round's
// --resolves of a PR's finding is refused, and one recorded anyway clears nothing (#1729 r2 F1).
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { temp } from "../landing/forge/merged-lineage-harness.process.test.ts";
import { holdAction, linkedFindings, linkedResolutions, linkedRows } from "./entry.ts";
import type { Recorded, Row, TailHooks } from "./entry.ts";
import { independence, OPTIONS } from "./lineage-findings-cases.test.ts";
import {
  ledgerRows,
  namespaces,
  pr,
  ranged,
  run,
  stateOf,
} from "./round-e2e-harness.process.test.ts";
import { python } from "./turn-harness.process.test.ts";

const PR = "v1";
const ISSUE = "issue-5";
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

const body = String.raw`
receipts = mod("orch_review_receipts")

def ranges(repo_dir, row, pairs, history, options):
    command = lambda prior, runs, fix=False: "orch.py review-round " + " ".join(runs)
    try:
        receipts._validate_resolution_ranges(core, repo_dir, row, [tuple(pair) for pair in pairs],
                                             options, history, command, None)
    except ValueError as exc:
        return str(exc)
    return None

OPS = {"ranges": ranges}
`;

type Linked = ReturnType<typeof recorded>;
/** `--resolves` over the earlier `rows`, as the round's evidence check runs it; `undefined` accepts. */
function resolving(cwd: string, rows: () => Linked): TailHooks["evidence"] {
  return (effective, turn) => {
    const runs = Array.isArray(turn.record.resolves) ? turn.record.resolves.map(String) : [];
    const earlier = rows();
    const history = linkedRows(earlier.pr, earlier.issues).map(({ row }) => row);
    const ranges = (pairs: readonly (readonly [number, Row])[]) => {
      const [answer] = python(body, [["ranges", cwd, effective, pairs, history, OPTIONS]]);
      return (answer as [string, string | null])[1] ?? undefined;
    };
    const turned = { ref: String(effective.ref), row: effective };
    return linkedResolutions(turned, runs, earlier, OPTIONS, () => "orch.py review-round", ranges);
  };
}

void test("an issue's finding holds the PR; the printed command, run by the TypeScript round with Python's range check, resolves it only on its own range, and the PR lands (#1716, #1729 r1 F3)", () => {
  const checkout = pr("linked-e2e");
  const { cwd, base, head: first } = checkout;
  checkout.write("src/a.ts", "export const a = 2;\n");
  const head = checkout.commit("fix");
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
    [...finding, ...ranged(base, first)],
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
  assert.deepEqual(held.holds, [{ ref: ISSUE, run: "r1", base, head: first }]);
  const action = holdAction(held, fix);
  assert.ok(action !== undefined);
  assert.deepEqual(action.lines, [`review findings: r1 on ${ISSUE} at ${base}..${first}`]);
  const prefix = "hold landing; resolve the findings with ";
  assert.ok(action.action.startsWith(prefix), action.action);
  // The printed command, with the review's own run ID, result and range.
  const printed = action.action.slice(prefix.length).replace('"$REVIEW_RUN_ID"', "r3");
  const [command, ...argv] = printed.split(" ");
  assert.equal(command, "review-round");
  const [onTip, onFinding] = namespaces(cwd, [
    [...argv, "--result", "clean", ...ranged(base, head)],
    [...argv, "--result", "clean", ...ranged(base, first)],
  ]) as [Row, Row];
  const before = ledgerRows(ledger);
  const refuses = (a: Row, rows: () => Linked, message: string) => {
    const refused = run({ ...a, ledger }, stateOf("r", PR), {
      ...range,
      evidence: resolving(cwd, rows),
    });
    assert.equal(refused.rc, 1);
    assert.ok(refused.out.join("\n").includes(message), refused.out.join("\n"));
    assert.deepEqual(ledgerRows(ledger), before);
    assert.deepEqual(verdict().holds, held.holds);
  };
  const linked = () => recorded(ledger);
  // Over the PR's rounds alone the issue's run is no earlier finding.
  refuses(
    onTip,
    () => ({ pr: recorded(ledger).pr, issues: [] }),
    "--resolves r1 requires an earlier findings run for this item",
  );
  // A review of the tip does not cover the finding of the earlier head: Python's range check refuses.
  refuses(onTip, linked, "--resolves r1 is outside review r3's range");
  // A review of the finding's own range resolves it.
  const accepted = run({ ...onFinding, ledger }, stateOf("r", PR), {
    ...range,
    evidence: resolving(cwd, linked),
  });
  assert.equal(accepted.rc, 0, accepted.out.join("\n"));
  assert.deepEqual(ledgerRows(ledger).at(-1)?.resolves, ["r1"]);
  const landed = verdict();
  assert.deepEqual([landed.holds, landed.ignored], [[], []]);
  assert.equal(holdAction(landed, fix), undefined);
});

void test("an issue round's --resolves of a PR's finding is refused, and one recorded without the check leaves it held (#1729 r2 F1)", () => {
  const checkout = pr("linked-e2e-cross");
  const { cwd, base, head: first } = checkout;
  checkout.write("src/a.ts", "export const a = 3;\n");
  const head = checkout.commit("fix");
  const security = ["--result", "findings", "--finding-class", "security=1"];
  const [found, clean, resolves] = namespaces(cwd, [
    ["--ref", PR, "--run-id", "r1", ...security, ...ranged(base, first)],
    ["--ref", ISSUE, "--run-id", "r2", "--result", "clean", ...ranged(base, head)],
    [
      "--ref",
      ISSUE,
      "--run-id",
      "r3",
      "--result",
      "clean",
      "--resolves",
      "r1",
      ...ranged(base, first),
    ],
  ]) as [Row, Row, Row];
  const ledger = join(temp, "linked-e2e-cross.jsonl");
  writeFileSync(ledger, "");
  const range = { cwd, base, head };
  assert.equal(run({ ...found, ledger }, stateOf("r", PR), range).rc, 0);
  assert.equal(run({ ...clean, ledger }, stateOf("r", ISSUE), range).rc, 0);
  const verdict = () =>
    linkedFindings({
      ...recorded(ledger),
      landing: { base, head },
      options: OPTIONS,
      independence: independence(),
    });
  const holds = [{ ref: PR, run: "r1", base, head: first }];
  assert.deepEqual(verdict().holds, holds);
  const before = ledgerRows(ledger);
  const evidence = resolving(cwd, () => recorded(ledger));
  const refused = run({ ...resolves, ledger }, stateOf("r", ISSUE), { ...range, evidence });
  const out = refused.out.join("\n");
  assert.equal(refused.rc, 1, out);
  assert.ok(out.includes("--resolves r1 requires an earlier findings run for this item"), out);
  assert.deepEqual(ledgerRows(ledger), before);
  assert.equal(run({ ...resolves, ledger }, stateOf("r", ISSUE), range).rc, 0);
  assert.deepEqual(ledgerRows(ledger).at(-1)?.resolves, ["r1"]);
  assert.deepEqual([verdict().holds, verdict().ignored], [holds, []]);
});
