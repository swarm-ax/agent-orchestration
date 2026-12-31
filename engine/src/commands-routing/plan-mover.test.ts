// #618: the plan chain is not ported, so a reviewed head holding a plan's implementation defers.
import assert from "node:assert/strict";
import { test } from "node:test";

import { runWithoutPython } from "../commands/shared/standalone.ts";
import { deferPlanChain } from "./select-subject.ts";

const [tip, other, moved, reviewed] = ["1", "2", "3", "4"].map((digit) => digit.repeat(40));

void test("the plan chain defers when the reviewed head holds a plan's implementation", () => {
  const plan = { event: "implementation", base: tip };
  const rows = [
    { ...plan, ref: "unrelated", head: other },
    { ...plan, ref: "step-400", head: moved },
    { event: "review-round", base: tip, head: reviewed, ref: "step-400" },
  ];
  const within = (older: string, newer: string): boolean => newer === "HEAD" || older === moved;
  const outcome = runWithoutPython(() => {
    try {
      deferPlanChain(rows, tip, within);
    } catch {
      return "deferred";
    }
    return "passed";
  });
  assert.equal(outcome, "deferred");
});
