// A merge-chain landing binds its receipt to the ledger and target it approved (#3429 part 5).
// Set AO_TEST_LAND_CHECK_BINARY to run the same cases on a native build.
//
// Change                             | Attempt | Python | Native | Must never happen
// -----------------------------------|---------|--------|--------|------------------
// none, or another remote ref        | first   | 0      | 0      | a second chain row
// origin/main moved or deleted       | first   | 3      | 3      | a receipt for the former target
// blocking review-round after chain  | first   | 3 (1)  | 3      | a receipt over a recorded finding
// another item's finding after chain | first   | 0      | 0      | a hold for an unrelated row
// none, or another remote ref        | retry   | 3 (2)  | 0      | a second chain row
// origin/main moved                  | retry   | 3      | 3      | a receipt for the former target
// blocking review-round              | retry   | 3      | 3      | a receipt over a recorded finding
// (1) Without a chain row Python does not read the ledger again and writes the receipt.
// (2) Python asks for a rerun after any row of the item; the native command decides again.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";

import {
  chainRows,
  publication,
  STALE,
  type Outcome,
  type Step,
} from "./merge-publication-fixture.process.test.ts";

const binary = process.env["AO_TEST_LAND_CHECK_BINARY"];
const NODE = [process.execPath, resolve(import.meta.dirname, "../../cli.ts")];
const ENGINES = [["Node", NODE], ...(binary === undefined ? [] : [["the binary", [binary]]])] as [
  string,
  readonly string[],
][];

for (const shape of ["chain", "exact"] as const)
  void test(`${shape}: the receipt is bound to the target and to the ledger after the chain row`, async (t) => {
    const fx = publication(t, shape);
    const { move, delete: remove, ...rows } = fx.actions;
    const chained = shape === "chain" ? 1 : 0;
    const settles = (out: Outcome, steps: readonly Step[], code: number, says: string) => {
      assert.equal(out.fired, steps.length);
      assert.equal(out.exitCode, code, out.stdout + out.stderr);
      assert.ok(out.stdout.includes(says), out.stdout);
      assert.equal(out.receipt === STALE, code !== 0);
      assert.equal(chainRows(out).length, chained);
    };
    const passes = "pass the receipt to the repository's landing process";
    const target = "refs/remotes/origin/main changed before writing the landing receipt";
    const finding = "review findings: late-block";
    const first: [string, Step[], number, string][] = [
      ["no change", [], 0, passes],
      ["another remote ref", [["final", rows["another ref"]]], 0, passes],
      ["another item's finding", [["policy", rows["another item's finding"]]], 0, passes],
      ["a moved target", [["final", move]], 3, target],
      ["a deleted target", [["final", remove]], 3, target],
      ["a blocking review-round", [["policy", rows["locked finding"]]], 3, finding],
    ];
    const again: Step = ["policy", rows["clean row"]];
    const retry: [string, Step[], number, string][] = [
      ["no further change", [again], 0, passes],
      ["another remote ref", [again, ["final", rows["another ref"]]], 0, passes],
      ["a moved target", [again, ["final", move]], 3, target],
      ["a blocking review-round", [again, ["policy", rows["locked finding"]]], 3, finding],
    ];
    for (const [name, steps, code, says] of first) {
      const oracle = fx.run("python", steps);
      const late = says === finding;
      const expected = late && chained === 0 ? 0 : code;
      assert.equal(oracle.exitCode, expected, oracle.stdout + oracle.stderr);
      for (const [engine, command] of ENGINES)
        await t.test(`${engine}, first attempt: ${name}`, () => {
          const out = fx.run(command, steps);
          settles(out, steps, code, says);
          assert.deepEqual(chainRows(out), chainRows(oracle));
          // Python refuses a late finding as changed evidence; the native command names it.
          if (late) return;
          assert.equal(out.receipt, oracle.receipt);
          assert.equal(out.stdout, oracle.stdout);
        });
    }
    for (const [name, steps, code, says] of retry)
      for (const [engine, command] of ENGINES)
        await t.test(`${engine}, retry: ${name}`, () =>
          settles(fx.run(command, steps), steps, code, says),
        );
  });
