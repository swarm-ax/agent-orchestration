// L2 end to end (#617, CRA #1329 P2-1): Python's own review-round CLI records each round on a temp
// ledger in a real checkout, as it does for every deferred round, and the bridge then runs the
// lineage ports over a temp v4 store. Python's clean round certifies; its replay appends nothing
// and the bridge adds nothing; another run's concurrent append is left alone; and Python's
// `--cap --close-and-redesign` at the cap closes v1 at its certified head, so v2 starts one deeper.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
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
    afterPython(ledger, mark, runId === undefined ? { ref: "v1" } : { ref: "v1", runId }, ports);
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
