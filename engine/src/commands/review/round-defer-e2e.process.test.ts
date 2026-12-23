// review-round end to end where only Python can finish the round (b4i-r1): the command defers, and
// a deferred round prints nothing and writes nothing, because Python reruns it from the start. A
// host without an identity and a ledger due to rotate defer inside the writer, after the round's
// lines were ready (F2). F1's held classification is TypeScript's since A6
// (verification-hold-e2e.process.test.ts).
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { ROTATE_BYTES } from "../ledger/store.ts";
import type { Row } from "./entry.ts";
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

/** A round of `ns` that must defer, with `host` as the writer's environment: what it printed and
 *  the ledger's bytes after it. */
function deferred(ns: Row, state: State, range: Range, host?: Readonly<Record<string, string>>) {
  const out: string[] = [];
  assert.throws(() => run(ns, state, range, undefined, null, undefined, out, host), Defer);
  return [out, readFileSync(String(ns.ledger), "utf8")];
}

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
