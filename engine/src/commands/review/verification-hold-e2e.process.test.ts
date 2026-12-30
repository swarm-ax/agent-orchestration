// review-round end to end for the verification hold (A6): a round whose recorded row carries
// unexecuted items holds for its required verification, as orch_review_verification.hold does,
// whether the turn amends the row (b4i-r1 F1's classification) or replays it. Python's own CLI
// records the first round from a report, so the rows are its own, and the same argv through Python on
// a copy of the ledger gives the row and the hold TypeScript must match; the fix command is the
// harness's stand-in, so only its place in the action is compared. A hold the port cannot render
// fails before the amend, and the ledger keeps its bytes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { Row } from "./entry.ts";
import {
  ledgerRows,
  namespaces,
  pr,
  rangeEnv,
  ranged,
  run,
  stateOf,
} from "./round-e2e-harness.process.test.ts";
import type { State } from "./round-harness.process.test.ts";

const orch = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const HELD = "action: hold required verification (test pending)";
/** The options Python's `_review_options` reads from an empty assets file, as the report uses them. */
const OPTIONS: Row = {
  max_self_passes: 2,
  max_rounds: 3,
  on_cap: "final-review",
  post_cap_fix_review: "never",
  stop_on_regression: true,
  after_cap_blocking: [],
  allow_authorized_exception: false,
};

/** Python's review-round CLI in `cwd` on `ledger`, with `home` for its state: its code and output. */
function python(cwd: string, ledger: string, home: string, argv: readonly string[]) {
  const state = { HOME: home, XDG_STATE_HOME: join(home, "state"), AO_NO_DAEMON: "1" };
  const args = ["-B", orch, "review-round", ...argv, "--repo-dir", cwd, "--ledger", ledger];
  const py = spawnSync("python3", args, { encoding: "utf8", env: rangeEnv(state) });
  assert.equal(py.stderr, "");
  return { rc: py.status, out: py.stdout };
}

/**
 * A PR whose r1 Python recorded from a report with an unexecuted item, and the argv that classifies
 * it: the round's ledger, a home with an empty assets file both sides read, and the state.
 */
function opened(name: string) {
  const { cwd, base, head } = pr(name);
  const home = join(cwd, "..", `${name}-home`);
  mkdirSync(home);
  const assets = join(home, "assets.yaml");
  writeFileSync(assets, "");
  const shared = ["--ref", "12", "--run-id", "r1", ...ranged(base, head), "--assets", assets];
  const argv = [...shared, "--result", "regression", "--finding-class", "other=1"];
  const [ns] = namespaces(cwd, [argv]) as [Row];
  const ledger = String(ns.ledger);
  const report = join(home, "report.md");
  writeFileSync(report, "VERDICT: regression\nUNEXECUTED: test pending\n");
  const first = python(cwd, ledger, home, [...shared, "--from-report", report]);
  assert.deepEqual([first.rc, first.out.includes(HELD)], [3, true]);
  const [recorded] = ledgerRows(ledger) as [Row];
  assert.deepEqual([recorded.result, recorded.unexecuted], ["regression", ["test pending"]]);
  const state: State = {
    ...stateOf(String(recorded.repo), "12"),
    options: { checkout: OPTIONS, target: OPTIONS, none: OPTIONS },
  };
  return { cwd, base, head, home, ns, ledger, argv, state };
}

/** The review rows without the time each write stamps and the fields of the harness's stand-ins:
 *  the writer's host and skill version, and the identity router's shadow. */
const rounds = (path: string): Row[] =>
  ledgerRows(path)
    .filter((row) => row.event === "review-round")
    .map(({ ts: _ts, host_id: _host, skill_version: _skill, ref_shadow: _shadow, ...row }) => row);

void test("a classification of a round held for its unexecuted items appends the amend and holds it as Python does (A6, b4i-r1 F1)", () => {
  const { cwd, base, head, home, ns, ledger, argv, state } = opened("e2e-hold-amend");
  const copy = join(dirname(ledger), "e2e-hold-amend-python.jsonl");
  copyFileSync(ledger, copy);
  const out: string[] = [];
  const rc = run(ns, state, { cwd, base, head }, undefined, null, undefined, out).rc;
  const py = python(cwd, copy, home, argv);
  // The same action, but for the fix command (the harness's stand-in) and the ledger it names.
  // Python's compatibility check and identity router print their own lines; the harness stands in
  // for both.
  const action = (line: string): string => {
    const named = line.replaceAll(copy, ledger);
    const [at, waiver] = [named.indexOf("record with "), named.indexOf("; or have the owner run")];
    return at < 0
      ? named
      : `${named.slice(0, at)}record with <fix>${waiver < 0 ? "" : named.slice(waiver)}`;
  };
  const lines = py.out.split("\n").slice(0, -1);
  const own = (line: string) => !line.startsWith("warning: ") && !line.startsWith("advisory: ");
  const printed = lines.filter(own).map(action);
  assert.deepEqual([rc, out.map(action), lines.length - printed.length], [py.rc, printed, 2]);
  assert.ok(printed.at(-1)?.startsWith(HELD) === true, printed.at(-1));
  assert.deepEqual(rounds(ledger), rounds(copy));
  const classes = rounds(ledger).map((row) => [row.finding_classes, row.unexecuted]);
  assert.deepEqual(classes, [
    [null, ["test pending"]],
    [{ other: 1 }, ["test pending"]],
  ]);
  // Rerun with lineage on, the round replays the classified row: it holds again, writes nothing and
  // nothing warns.
  const amended = readFileSync(ledger, "utf8");
  const [again, warned]: [string[], string[]] = [[], []];
  const replay = run(ns, state, { cwd, base, head }, {}, null, undefined, again, undefined, warned);
  assert.deepEqual([replay.rc, again.map(action), warned], [3, printed, []]);
  assert.equal(readFileSync(ledger, "utf8"), amended);
});

void test("a hold the port cannot render fails before the amend, without Python (A6)", () => {
  const { cwd, base, head, ns, ledger, state } = opened("e2e-hold-unrendered");
  // Python reads `allow_authorized_exception` for a ranged row after its write: without it the
  // port cannot finish the hold, so reject this impossible options shape before changing the ledger.
  const { allow_authorized_exception: _allow, ...partial } = OPTIONS;
  const options = { checkout: partial, target: partial, none: partial };
  const unread: State = { ...state, warning: "drift", options };
  const before = readFileSync(ledger, "utf8");
  const out: string[] = [];
  const { rc } = run(ns, unread, { cwd, base, head }, undefined, null, undefined, out);
  assert.equal(rc, 1);
  assert.ok(out.at(-2)?.startsWith("error: ") === true);
  assert.ok(out.at(-1)?.startsWith("action: ") === true);
  assert.equal(readFileSync(ledger, "utf8"), before);
});
