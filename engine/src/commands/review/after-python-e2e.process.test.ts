// L2 end to end (#617, CRA #1329 P2-1): Python's own review-round CLI records each round on a temp
// ledger in a real checkout, as it does for every deferred round, and the bridge then runs the
// lineage ports over a temp v4 store. Python's clean round certifies; its replay appends nothing
// and the bridge adds nothing; another run's concurrent append is left alone; and Python's
// `--cap --close-and-redesign` at the cap closes v1 at its certified head, so v2 starts one deeper.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { listRecentPrLineage, openStateStore } from "../../state-store/entry.ts";
import { gitEnv, temp } from "../landing/forge/merged-lineage-harness.process.test.ts";
import { afterPython, beforePython } from "./after-python.ts";
import { roundLineage } from "./entry.ts";
import {
  certified,
  gitIn,
  paths,
  pr,
  rangeEnv,
  ranged,
  v4,
} from "./round-e2e-harness.process.test.ts";

const orch = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const OPTIONS = { max_rounds: 3, stop_on_regression: false, after_cap_blocking: [] };

void test("Python's rounds certify and close through the bridge; a replay and another run add nothing (L2)", () => {
  const checkout = pr("l2-bridge");
  const { cwd, base, head: h1 } = checkout;
  const ledger = join(temp, "l2-bridge.jsonl");
  const home = join(temp, "l2-bridge-home");
  mkdirSync(home);
  const report = join(home, "report.md");
  writeFileSync(report, "VERDICT: clean\n");
  const stateDb = v4("l2-bridge.sqlite");
  const warned: string[] = [];
  const lineage = roundLineage(
    { ...gitEnv, AO_DAEMON_STATE_STORE: stateDb },
    () => 2,
    (line) => {
      warned.push(line);
    },
  )(cwd);
  const ports = { options: () => OPTIONS, lineage };
  /** Python's review-round in the checkout, then the bridge for `ref` and `runId`. */
  const round = (argv: readonly string[], runId?: string) => {
    const mark = beforePython(ledger);
    const state = { HOME: home, XDG_STATE_HOME: join(home, "state"), AO_NO_DAEMON: "1" };
    const args = ["-B", orch, "review-round", ...argv, "--repo-dir", cwd, "--ledger", ledger];
    const py = spawnSync("python3", args, { encoding: "utf8", env: rangeEnv(state) });
    const invocation = { repo: "r", ref: "v1" };
    afterPython(ledger, mark, runId === undefined ? invocation : { ...invocation, runId }, ports);
    return [py.status, py.stdout] as const;
  };
  const clean = ["--ref", "v1", "--run-id", "r1", "--from-report", report, ...ranged(base, h1)];
  assert.deepEqual(round(clean, "r1")[0], 0);
  const pending = paths.map((path) => ["r", "v1", path, `${h1}?`]);
  assert.deepEqual([warned, certified(stateDb)], [[], pending]);
  // Python's replay of the same run appends nothing, so the bridge adds nothing.
  assert.deepEqual(round(clean, "r1")[0], 0);
  assert.deepEqual([warned, certified(stateDb)], [[], pending]);
  // v1 grows. Another run's clean round lands while this invocation (r2) runs: it is not r2's.
  checkout.write("lib/b.ts", "export const b = 1;\nexport const grown = 1;\n");
  const h2 = checkout.commit("v1 grows");
  const other = ["--ref", "v1", "--run-id", "r9", "--result", "clean", ...ranged(base, h2)];
  assert.equal(round(other, "r2")[0], 0);
  assert.deepEqual(certified(stateDb), pending);
  // r2 and r3 find blockers, each on its own range (Python counts a range once), fewer each time so
  // no divergence closes v1, up to the cap. Python's close-and-redesign then closes v1 at H1.
  const blocked = (count: number) => [
    "--result",
    "findings",
    "--finding-class",
    `security=${count}`,
  ];
  const r2 = ["--ref", "v1", "--run-id", "r2", ...blocked(2), ...ranged(base, h2)];
  assert.equal(round(r2, "r2")[0], 0);
  checkout.write("lib/b.ts", "export const b = 1;\nexport const grown = 2;\n");
  const h3 = checkout.commit("v1 grows again");
  round(["--ref", "v1", "--run-id", "r3", ...blocked(1), ...ranged(base, h3)], "r3");
  assert.deepEqual(certified(stateDb), pending);
  const [capped, said] = round(["--ref", "v1", "--cap", "--close-and-redesign"]);
  assert.equal(capped, 0, said);
  assert.deepEqual(warned, []);
  const store = openStateStore(stateDb, { nowMs: 1 });
  let closed;
  try {
    closed = listRecentPrLineage(store, "r", 0).map((entry) => [entry.prRef, entry.closedHeadSha]);
  } finally {
    store.close();
  }
  assert.deepEqual(closed, [["v1", h1]]);
  assert.ok(certified(stateDb).every(([, , , v]) => String(v).startsWith(`${h1}~`)));
  // The redesign branches from the base and starts one deeper.
  gitIn(cwd, "checkout", "-q", "-b", "v2", base);
  checkout.write("src/a.ts", "export const a = 1;\n");
  checkout.write("lib/b.ts", "export const b = 2;\n");
  const v2 = checkout.commit("v2");
  const started = lineage.start({ repo: "r", ref: "v2", base, head: v2 });
  assert.deepEqual([started.start?.depth, started.notice], [1, undefined]);
});

void test("an author's run and another repository's rounds of the ref never certify (l2-r1 F1, F2)", () => {
  const checkout = pr("l2-shared");
  const { cwd, base, head: h1 } = checkout;
  const other = pr("l2-other");
  gitIn(other.cwd, "remote", "set-url", "origin", "https://github.com/o/other.git");
  const ledger = join(temp, "l2-shared.jsonl");
  const home = join(temp, "l2-shared-home");
  mkdirSync(home);
  const report = join(home, "report.md");
  writeFileSync(report, "VERDICT: clean\n");
  const stateDb = v4("l2-shared.sqlite");
  const warned: string[] = [];
  const lineage = roundLineage(
    { ...gitEnv, AO_DAEMON_STATE_STORE: stateDb },
    () => 2,
    (line) => {
      warned.push(line);
    },
  )(cwd);
  const ports = { options: () => OPTIONS, lineage };
  const state = { HOME: home, XDG_STATE_HOME: join(home, "state"), AO_NO_DAEMON: "1" };
  const python = (dir: string, argv: readonly string[]) => {
    const args = ["-B", orch, "review-round", ...argv, "--repo-dir", dir, "--ledger", ledger];
    return spawnSync("python3", args, { encoding: "utf8", env: rangeEnv(state) });
  };
  const store = () => {
    const opened = openStateStore(stateDb, { nowMs: 1 });
    try {
      return listRecentPrLineage(opened, "r", 0).map((entry) => entry.prRef);
    } finally {
      opened.close();
    }
  };
  // F1: the implementer's run a1 completed on v1, and Python records a clean round under a1.
  const done = { event: "complete", role: "implementer", run_id: "a1", repo: "r", ref: "v1" };
  appendFileSync(ledger, `${JSON.stringify({ ...done, ts: "2026-12-23T00:00:00Z" })}\n`);
  let mark = beforePython(ledger);
  const authored = ["--ref", "v1", "--run-id", "a1", "--from-report", report, ...ranged(base, h1)];
  const recorded = python(cwd, authored);
  assert.equal(recorded.status, 0, `${recorded.stdout}${recorded.stderr}`);
  afterPython(ledger, mark, { repo: "r", ref: "v1", runId: "a1" }, ports);
  assert.deepEqual([warned, certified(stateDb)], [[], []]);
  // F2: r's premature close of v7 (rc 3) while other records v7's first, clean round. Python
  // holds a second repository's round of a ref the ledger already records, so this is the order
  // in which both reach the ledger.
  mark = beforePython(ledger);
  const early = python(cwd, ["--ref", "v7", "--cap", "--close-and-redesign"]);
  assert.equal(early.status, 3, `${early.stdout}${early.stderr}`);
  const o1 = ["--ref", "v7", "--run-id", "o1", "--from-report", report];
  const theirs = python(other.cwd, [...o1, ...ranged(other.base, other.head)]);
  assert.equal(theirs.status, 0, `${theirs.stdout}${theirs.stderr}`);
  afterPython(ledger, mark, { repo: "r", ref: "v7" }, ports);
  assert.deepEqual([warned, certified(stateDb), store()], [[], [], []]);
});

const TORN = '{"event":"complete",';
const MALFORMED =
  "lineage: rounds not bridged (a ledger line is malformed); Python's round stands without cross-PR lineage";

/** A checkout, a temp ledger and v4 store, Python's review-round in it, and the bridge's ports. */
function torn(name: string) {
  const checkout = pr(name);
  const ledger = join(temp, `${name}.jsonl`);
  const home = join(temp, `${name}-home`);
  mkdirSync(home);
  const report = join(home, "report.md");
  writeFileSync(report, "VERDICT: clean\n");
  const stateDb = v4(`${name}.sqlite`);
  const warned: string[] = [];
  const lineage = roundLineage(
    { ...gitEnv, AO_DAEMON_STATE_STORE: stateDb },
    () => 2,
    (line) => {
      warned.push(line);
    },
  )(checkout.cwd);
  const ports = { options: () => OPTIONS, lineage };
  const state = { HOME: home, XDG_STATE_HOME: join(home, "state"), AO_NO_DAEMON: "1" };
  const python = (argv: readonly string[]) => {
    const args = ["-B", orch, "review-round", ...argv, "--repo-dir", checkout.cwd];
    const py = spawnSync("python3", [...args, "--ledger", ledger], {
      encoding: "utf8",
      env: rangeEnv(state),
    });
    assert.equal(py.status, 0, `${py.stdout}${py.stderr}`);
  };
  /** The ledger without the torn line at its end. */
  const repair = () => writeFileSync(ledger, readFileSync(ledger, "utf8").slice(0, -TORN.length));
  return { checkout, ledger, report, stateDb, warned, ports, python, repair };
}

void test("a torn ledger line after Python's clean round certifies nothing (l2-r2 F7)", () => {
  const { checkout, ledger, report, stateDb, warned, ports, python, repair } = torn("l2-torn");
  const { base, head: h1 } = checkout;
  // The reviewer's repro: the mark, Python's clean round a1 over the full range, then a torn line.
  const mark = beforePython(ledger);
  python(["--ref", "v1", "--run-id", "a1", "--from-report", report, ...ranged(base, h1)]);
  appendFileSync(ledger, TORN);
  afterPython(ledger, mark, { repo: "r", ref: "v1", runId: "a1" }, ports);
  assert.deepEqual([warned, certified(stateDb)], [[MALFORMED], []]);
  // Without the torn line, the same round certifies.
  repair();
  afterPython(ledger, mark, { repo: "r", ref: "v1", runId: "a1" }, ports);
  const pending = paths.map((path) => ["r", "v1", path, `${h1}?`]);
  assert.deepEqual([warned, certified(stateDb)], [[MALFORMED], pending]);
});

void test("a torn ledger line after Python's divergence close neither closes nor seals (l2-r2 F7)", () => {
  const { checkout, ledger, report, stateDb, warned, ports, python, repair } = torn("l2-torn-carb");
  const { base, head: h1 } = checkout;
  let mark = beforePython(ledger);
  python(["--ref", "v1", "--run-id", "r1", "--from-report", report, ...ranged(base, h1)]);
  afterPython(ledger, mark, { repo: "r", ref: "v1", runId: "r1" }, ports);
  const pending = paths.map((path) => ["r", "v1", path, `${h1}?`]);
  assert.deepEqual([warned, certified(stateDb)], [[], pending]);
  // Two rounds with one security finding each do not converge, so Python records r3 with
  // `carb_decision: redesign-required`.
  const blocked = ["--result", "findings", "--finding-class", "security=1"];
  checkout.write("lib/b.ts", "export const b = 1;\nexport const grown = 1;\n");
  const h2 = checkout.commit("v1 grows");
  python(["--ref", "v1", "--run-id", "r2", ...blocked, ...ranged(base, h2)]);
  checkout.write("lib/b.ts", "export const b = 1;\nexport const grown = 2;\n");
  const h3 = checkout.commit("v1 grows again");
  mark = beforePython(ledger);
  python(["--ref", "v1", "--run-id", "r3", ...blocked, ...ranged(base, h3)]);
  const lines = readFileSync(ledger, "utf8").trimEnd().split("\n");
  const rows = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const r3 = rows.find((row) => row.event === "review-round" && row.run_id === "r3");
  assert.equal(r3?.carb_decision, "redesign-required", lines.slice(-3).join("\n"));
  appendFileSync(ledger, TORN);
  afterPython(ledger, mark, { repo: "r", ref: "v1", runId: "r3" }, ports);
  const closed = () => {
    const store = openStateStore(stateDb, { nowMs: 1 });
    try {
      return listRecentPrLineage(store, "r", 0).map((entry) => [entry.prRef, entry.closedHeadSha]);
    } finally {
      store.close();
    }
  };
  assert.deepEqual([warned, certified(stateDb), closed()], [[MALFORMED], pending, []]);
  // Without the torn line, the same close records v1 at its certified head.
  repair();
  afterPython(ledger, mark, { repo: "r", ref: "v1", runId: "r3" }, ports);
  assert.deepEqual([warned, closed()], [[MALFORMED], [["v1", h1]]]);
});
