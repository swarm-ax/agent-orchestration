import { test } from "node:test";

import { capFixture, type Row } from "./cap-landing-fixture.test.ts";

const options = { max_rounds: 1, post_cap_fix_review: "once" };
const original = { cap_v1: 1, cycle: "c", spend_run: "run1", candidate: "ORIGINAL" };
const bound = { ...original, worker_run: "final" };
const verdict = {
  cap_decision: "land",
  cap_cycle: "c",
  run_id: "final",
  role: "reviewer",
  provider: "local",
  model: "beta",
  effort: "high",
  implementer: "alpha",
};
const cases: [Row, Row[], number, string][] = [
  [original, [], 3, "save current provider:model"],
  [{ ...original, selection: "s" }, [], 3, "dispatch-check"],
  [bound, [], 3, "review-round"],
  [bound, [verdict], 0, ""],
  [bound, [{ ...verdict, evidence: [] }], 3, "restore the independent"],
  [bound, [{ ...verdict, cap_cycle: "other" }], 3, "restore the bound"],
  [bound, [{ ...verdict, cap_decision: "close-and-redesign" }], 3, "--close-and-redesign"],
  [{ ...bound, selection: "s" }, [{ ...verdict, cap_selection: "s" }], 3, "missing or duplicate"],
];
for (const [slot, final, code, pattern] of cases)
  void test("cap cycle " + (pattern || "land"), (t) => {
    const fx = capFixture(t, options);
    fx.parity(
      [...fx.rounds(1), fx.cap(slot), ...final.map((r) => ({ ...fx.first, ...r }))],
      code,
      pattern,
    );
  });

void test("a pending correction reserves the changed range", (t) => {
  const fx = capFixture(t, options);
  const head = fx.commit("fix");
  fx.parity([...fx.rounds(1), fx.cap(original)], 3, "review-" + head);
});
