// L1 end to end (#617, CRA #1329 P1-2): review-round records, in a real checkout, a design-gap round
// whose CARB decision is redesign-required. The PR's lineage then closes in the temp v4 store at the
// newest head a clean round certified (Q2 b), sealing that round's blobs under a fresh key. A replay
// of the closing round writes nothing and says nothing, and the redesign's first round starts one
// deeper under that key. Lineage prints nothing on stdout.
import assert from "node:assert/strict";
import { test } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { listRecentPrLineage, openStateStore } from "../../state-store/entry.ts";
import type { Row } from "./entry.ts";
import {
  certified,
  clean,
  gitIn,
  ledgerRows,
  namespaces,
  paths,
  pr,
  ranged,
  run,
  stateOf,
  v4,
} from "./round-e2e-harness.process.test.ts";

/** The store's pr_lineage rows: ref, closed head, depth and key. */
function closings(stateDb: string, repo: string): string[][] {
  const store = openStateStore(stateDb, { nowMs: 1 });
  try {
    return listRecentPrLineage(store, repo, 0).map((entry) =>
      [entry.prRef, entry.closedHeadSha, entry.depth, entry.lineageId].map(String),
    );
  } finally {
    store.close();
  }
}

void test("a design-gap round closes v1 at its last certified head, and v2's first round starts one deeper (L1)", () => {
  const checkout = pr("l1-close");
  const { cwd, base, head: h1, keys } = checkout;
  const stateDb = v4("l1-close.sqlite");
  const env = { AO_DAEMON_STATE_STORE: stateDb };
  const state = stateOf(keys.repo, "v1");
  // The same rounds on a second ledger without a store, to compare what each prints.
  const [one, bare] = namespaces(cwd, [
    clean("v1", ...ranged(base, h1)),
    clean("v1", ...ranged(base, h1)),
  ]) as [Row, Row];
  assert.deepEqual(run(one, state, { cwd, base, head: h1 }, env).warned, []);
  assert.equal(run(bare, state, { cwd, base, head: h1 }).rc, 0);
  // v1 grows to H2, and a round there finds a design gap: the CARB decision is a redesign.
  checkout.write("lib/b.ts", "export const b = 1;\nexport const grown = 1;\n");
  const h2 = checkout.commit("v1 grows");
  const gap = ["--ref", "v1", "--run-id", "r2", "--result", "design-gap"];
  const [parsed] = namespaces(cwd, [
    [...gap, "--finding-class", "security=1", ...ranged(base, h2)],
  ]);
  // The cap step's history holds r1, so the divergence check compares r2 with it.
  const range2 = { cwd, base, head: h2, rounds: ledgerRows(String(one.ledger)) };
  const two = run({ ...parsed, ledger: one.ledger }, state, range2, env);
  assert.deepEqual([two.warned, two.ledger[1]?.carb_decision], [[], "redesign-required"]);
  // Lineage prints nothing on stdout: the same round without a store prints the same lines.
  const without = run({ ...parsed, ledger: bare.ledger }, state, range2);
  assert.deepEqual([two.rc, two.out], [without.rc, without.out]);
  const [[ref, head, depth, key = ""] = []] = closings(stateDb, keys.repo);
  assert.deepEqual([ref, head, depth], ["v1", h1, "0"]);
  assert.ok(pythonRegex(String.raw`^~[0-9a-f]{32}\Z`).test(key), key);
  const sealed = paths.map((path) => [keys.repo, "v1", path, `${h1}${key}`]);
  assert.deepEqual(certified(stateDb), sealed);
  // A replay of the closing round writes nothing and says nothing.
  const again = run({ ...parsed, ledger: one.ledger }, state, range2, env);
  assert.deepEqual(
    [again.warned, closings(stateDb, keys.repo), certified(stateDb)],
    [[], [["v1", h1, "0", key]], sealed],
  );
  // The redesign branches from the base: its first round starts one deeper, under v1's key.
  gitIn(cwd, "checkout", "-q", "-b", "v2", base);
  checkout.write("src/a.ts", "export const a = 1;\n");
  checkout.write("lib/b.ts", "export const b = 2;\n");
  const v2 = checkout.commit("v2");
  const [first] = namespaces(cwd, [clean("v2", ...ranged(base, v2))]) as [Row];
  const got = run(first, stateOf(keys.repo, "v2"), { cwd, base, head: v2 }, env);
  assert.deepEqual([got.rc, got.warned, got.ledger[0]?.lineage_depth], [0, [], 1]);
});
