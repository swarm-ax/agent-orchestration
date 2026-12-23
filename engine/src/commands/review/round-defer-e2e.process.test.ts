// review-round end to end where only Python can finish the round (b4i-r1): the command defers, and
// a deferred round prints nothing and writes nothing, because Python reruns it from the start. A
// classification of a round whose verification Python holds would write before that hold (F1); a
// host without an identity and a ledger due to rotate defer inside the writer, after the round's
// lines were ready (F2). Python's own CLI records the first round of F1, so the rows are its own.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { ROTATE_BYTES } from "../ledger/store.ts";
import type { Row } from "./entry.ts";
import { Defer } from "./report-text.ts";
import {
  clean,
  ledgerRows,
  namespaces,
  pr,
  rangeEnv,
  ranged,
  run,
  stateOf,
} from "./round-e2e-harness.process.test.ts";
import type { Range } from "./round-e2e-harness.process.test.ts";
import type { State } from "./round-harness.process.test.ts";

const orch = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const HELD = "action: hold required verification (test pending)";

/** A fresh home beside `ledger`, for Python's assets, host identity and state. */
function homeOf(ledger: string, name: string): string {
  const home = join(dirname(ledger), name);
  mkdirSync(home);
  return home;
}

/** Python's review-round CLI in `cwd` on `ledger`, with `home` for its state: its code and output. */
function python(cwd: string, ledger: string, home: string, argv: readonly string[]) {
  const state = { HOME: home, XDG_STATE_HOME: join(home, "state"), AO_NO_DAEMON: "1" };
  const args = ["-B", orch, "review-round", ...argv, "--repo-dir", cwd, "--ledger", ledger];
  const py = spawnSync("python3", args, { encoding: "utf8", env: rangeEnv(state) });
  assert.equal(py.stderr, "");
  return { rc: py.status, out: py.stdout };
}

/** A round of `ns` that must defer, with `host` as the writer's environment: what it printed and
 *  the ledger's bytes after it. */
function deferred(ns: Row, state: State, range: Range, host?: Readonly<Record<string, string>>) {
  const out: string[] = [];
  assert.throws(() => run(ns, state, range, undefined, null, undefined, out, host), Defer);
  return [out, readFileSync(String(ns.ledger), "utf8")];
}

void test("a classification of a round Python holds for its unexecuted items defers before the write that hold follows (b4i-r1 F1)", () => {
  const { cwd, base, head } = pr("e2e-held-verification");
  const classify = ["--result", "regression", "--finding-class", "other=1"];
  const argv = ["--ref", "12", "--run-id", "r1", ...classify, ...ranged(base, head)];
  const [ns] = namespaces(cwd, [argv]) as [Row];
  const ledger = String(ns.ledger);
  const home = homeOf(ledger, "e2e-held-home");
  const report = join(home, "report.md");
  writeFileSync(report, "VERDICT: regression\nUNEXECUTED: test pending\n");
  const first = ["--ref", "12", "--run-id", "r1", "--from-report", report, ...ranged(base, head)];
  const opened = python(cwd, ledger, home, first);
  assert.deepEqual([opened.rc, opened.out.includes(HELD)], [3, true]);
  const before = readFileSync(ledger, "utf8");
  const [recorded] = ledgerRows(ledger) as [Row];
  assert.deepEqual([recorded.result, recorded.unexecuted], ["regression", ["test pending"]]);
  const state = { ...stateOf(String(recorded.repo), "12"), warning: "drift" };
  assert.deepEqual(deferred(ns, state, { cwd, base, head }), [[], before]);
  // Python's run of the same argv appends the classified row, then holds the round again.
  const amended = python(cwd, ledger, home, argv);
  assert.deepEqual([amended.rc, amended.out.includes(HELD)], [3, true]);
  const rows = ledgerRows(ledger).filter((row) => row.event === "review-round");
  const classes = rows.map((row) => [row.finding_classes, row.unexecuted]);
  assert.deepEqual(classes, [
    [null, ["test pending"]],
    [{ other: 1 }, ["test pending"]],
  ]);
  // Rerun with lineage on, the round replays the classified row: it defers, and nothing warns.
  const replayed = readFileSync(ledger, "utf8");
  const [out, warned]: [string[], string[]] = [[], []];
  const env = {};
  const rerun = () =>
    run(ns, state, { cwd, base, head }, env, null, undefined, out, undefined, warned);
  assert.throws(rerun, Defer);
  assert.deepEqual([out, warned, readFileSync(ledger, "utf8") === replayed], [[], [], true]);
});

void test("a self-review on a host without an identity defers before the round's lines: Python makes the identity, then writes (b4i-r1 F2)", () => {
  const { cwd, base, head, keys } = pr("e2e-no-host");
  const [ns] = namespaces(cwd, [["--ref", "main", "--run-id", "s1", "--self"]]) as [Row];
  const home = homeOf(String(ns.ledger), "e2e-no-host-home");
  const state = { ...stateOf(keys.repo, "main"), warning: "drift" };
  assert.deepEqual(deferred(ns, state, { cwd, base, head }, { HOME: home }), [[], ""]);
});

void test("a ledger due to rotate defers before the round's lines: Python rotates it, then writes (b4i-r1 F2)", () => {
  const { cwd, base, head, keys } = pr("e2e-rotate");
  const [ns] = namespaces(cwd, [clean("12", ...ranged(base, head))]) as [Row];
  const ledger = String(ns.ledger);
  const gate = {
    event: "gate",
    gate: "review-round",
    ref: "other",
    reason: "a".repeat(ROTATE_BYTES),
  };
  writeFileSync(ledger, `${JSON.stringify(gate)}\n`);
  const before = readFileSync(ledger, "utf8");
  const state = { ...stateOf(keys.repo, keys.rows[3]?.[0] ?? ""), warning: "drift" };
  const [out, after] = deferred(ns, state, { cwd, base, head });
  assert.deepEqual([out, after === before], [[], true]);
});
