// review-round end to end where only Python can finish the round (b4i-r1): the command defers, and
// a deferred round prints nothing and writes nothing, because Python reruns it from the start. A
// host without an identity, an ordered ledger and ledger preferences the append does not mirror
// defer in the writer's check, before the reviews lock exists (F2, a2b-r2 F2). A ledger due to
// rotate no longer defers: the writer rotates it as Python's append does, then records. F1's held
// classification is TypeScript's since A6 (verification-hold-e2e.process.test.ts).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { parseYaml } from "../../core/entry.ts";
import { ROTATE_BYTES } from "../ledger/store.ts";
import type { Row, StorageAssets } from "./entry.ts";
import { Defer } from "./report-text.ts";
import { clean, namespaces, pr, ranged, run, stateOf } from "./round-e2e-harness.process.test.ts";
import type { Range } from "./round-e2e-harness.process.test.ts";
import type { State } from "./round-harness.process.test.ts";

/** A fresh home beside `ledger`, for Python's assets, host identity and state. */
function homeOf(ledger: string, name: string): string {
  const home = join(dirname(ledger), name);
  mkdirSync(home);
  return home;
}

/** A round of `ns` that must defer, with `host` as the writer's environment and `assets` as its
 *  assets: what it printed, the ledger's bytes after it, and whether the reviews lock exists. */
function deferred(
  ns: Row,
  state: State,
  range: Range,
  host?: Readonly<Record<string, string>>,
  assets?: StorageAssets,
) {
  const out: string[] = [];
  const ledger = String(ns.ledger);
  const round = () => run(ns, state, range, undefined, null, undefined, out, host, [], {}, assets);
  assert.throws(round, Defer);
  return [out, readFileSync(ledger, "utf8"), existsSync(`${ledger}.reviews.lock.sqlite`)];
}

void test("a self-review on a host without an identity creates host-id and records the row", () => {
  const { cwd, base, head, keys } = pr("e2e-no-host");
  const [ns] = namespaces(cwd, [["--ref", "main", "--run-id", "s1", "--self"]]) as [Row];
  const home = homeOf(String(ns.ledger), "e2e-no-host-home");
  const state = { ...stateOf(keys.repo, "main"), warning: "drift" };
  const got = run(ns, state, { cwd, base, head }, undefined, null, undefined, [], { HOME: home });
  assert.equal(got.rc, 0);
  const created = readFileSync(
    join(home, ".local/state/agent-orchestration/host-id"),
    "utf8",
  ).trim();
  assert.equal(created.length, 32);
  const entry = got.ledger.at(-1);
  assert.ok(entry !== undefined);
  assert.equal(entry.host_id, created);
});

void test("an ordered ledger and ledger preferences the append does not mirror defer before the reviews lock", () => {
  const { cwd, base, head, keys } = pr("e2e-storage");
  const [ns] = namespaces(cwd, [clean("12", ...ranged(base, head))]) as [Row];
  const ledger = String(ns.ledger);
  const state = { ...stateOf(keys.repo, keys.rows[3]?.[0] ?? ""), warning: "drift" };
  const range = { cwd, base, head };
  const ledgerPreferences = (text: string): StorageAssets => ({
    map: parseYaml(text, { pythonNumerals: true }) as StorageAssets["map"],
    text,
  });
  for (const assets of [
    ledgerPreferences("preferences:\n  ledger:\n    layout: split\n"),
    ledgerPreferences("preferences:\n  ledger:\n    optimistic_attempts: 3\n"),
  ])
    assert.deepEqual(deferred(ns, state, range, undefined, assets), [[], "", false]);
  writeFileSync(`${ledger}.order`, "");
  assert.deepEqual(deferred(ns, state, range), [[], "", false]);
});

void test("a ledger due to rotate beside a rollup defers before the reviews lock and the writers' lock (rw-r1 F2)", () => {
  const { cwd, base, head, keys } = pr("e2e-rollup");
  const [ns] = namespaces(cwd, [clean("12", ...ranged(base, head))]) as [Row];
  const ledger = String(ns.ledger);
  const gate = {
    event: "gate",
    gate: "review-round",
    ref: "other",
    reason: "a".repeat(ROTATE_BYTES),
  };
  writeFileSync(ledger, `${JSON.stringify(gate)}\n`);
  writeFileSync(`${ledger}.rollup`, "");
  const before = readFileSync(ledger, "utf8");
  const state = { ...stateOf(keys.repo, keys.rows[3]?.[0] ?? ""), warning: "drift" };
  assert.deepEqual(deferred(ns, state, { cwd, base, head }), [[], before, false]);
  assert.equal(existsSync(`${ledger}.write.lock.sqlite`), false);
});

void test("a ledger due to rotate is rotated as Python's append rotates it, then the round records", () => {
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
  const got = run(ns, state, { cwd, base, head });
  assert.deepEqual([got.rc, got.ledger.map((row) => row.run_id)], [0, ["r1"]]);
  assert.equal(readFileSync(`${ledger}.archive-${"1".padStart(16, "0")}`, "utf8"), before);
  assert.ok(got.out.length > 0);
});

void test("review-round defers before writing when a previous round holds a float", () => {
  const { cwd, base, head, keys } = pr("e2e-float");
  const [ns] = namespaces(cwd, [clean("12", ...ranged(base, head))]) as [Row];
  const ledger = String(ns.ledger);
  const row = { event: "review-round", repo: keys.repo, ref: "12", run_id: "r0", base, head };
  const before = JSON.stringify(row).slice(0, -1) + ',"elapsed_s":1.0}\n';
  writeFileSync(ledger, before);
  const state = { ...stateOf(keys.repo, keys.rows[3]?.[0] ?? ""), warning: "drift" };
  // The history is read before the lock, so the deferral never takes it.
  assert.deepEqual(deferred(ns, state, { cwd, base, head }), [[], before, false]);
});
