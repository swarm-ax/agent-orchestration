// A spent review cap on `--ref` without `--target` (#617 C1-B5c). Python reports the cap before it
// reads the ranges, so a range that would defer on its own is still answered natively.
import { test } from "node:test";

import { findings, ref } from "./full-range-fixture.process.test.ts";
import { reviewOnly, type Row } from "./review-only-ranges-fixture.test.ts";

type Fixture = ReturnType<typeof reviewOnly>;
const round = (fx: Fixture, run_id: string, extra: Row = {}): Row => ({
  ...fx.first,
  implementer: "alpha",
  run_id,
  ...extra,
});

void test("a finding on a delta from another base holds on the spent cap", (t) => {
  const fx = reviewOnly(t, { max_rounds: 2 });
  const delta = { base: fx.head, head: fx.commit("more"), delta_from: fx.head };
  const rows = [round(fx, "run1", findings), round(fx, "run2", { ...delta, ...findings })];
  fx.parity(rows, 3, "review-round --cap ");
});

void test("a clean delta after findings on another base holds on the spent cap", (t) => {
  const fx = reviewOnly(t, { max_rounds: 2 });
  const head = fx.commit("more");
  const other = round(fx, "run1", { base: fx.head, head, ...findings });
  const delta = round(fx, "run2", { head, delta_from: fx.head, resolves: ["run1"] });
  fx.parity([other, delta], 3, "review-round --cap ");
});

/** One spent round, its bound correction slot, and the slot's final verdict on `head`. */
function corrected(fx: Fixture, verdict: Row, head = fx.head): Row[] {
  const slot = { event: "review-cap", repo: "demo", ref, base: fx.base, head, cap_v1: 1 };
  const candidate = head === fx.head ? "ORIGINAL" : "FIX";
  const cycle = { cycle: "c", spend_run: "run1", candidate, worker_run: "final" };
  const reviewer = { role: "reviewer", provider: "local", model: "beta", effort: "high" };
  return [
    round(fx, "run1"),
    { ...slot, ...cycle, decision: "final-review", ts: "2026-12-25T11:00:00Z" },
    round(fx, "final", { head, cap_cycle: "c", ...reviewer, ...verdict }),
  ];
}
const correction = {
  max_rounds: 1,
  post_cap_fix_review: "once",
  cross_family_high_risk: "strict",
};
const close = { cap_decision: "close-and-redesign" };

void test("a corrected review that closes the change on the exact range holds", (t) => {
  const fx = reviewOnly(t, correction);
  fx.parity(corrected(fx, close), 3, "--close-and-redesign");
});

void test("a corrected review that closes the change and resolves findings holds", (t) => {
  const fx = reviewOnly(t, correction);
  const verdict = { ...close, ...findings, resolves: ["run1"] };
  fx.parity(corrected(fx, verdict), 3, "--close-and-redesign");
});

void test("a corrected review that closes the change on a later head holds", (t) => {
  const fx = reviewOnly(t, correction);
  fx.parity(corrected(fx, close, fx.commit("fix")), 3);
});

void test("a corrected review that lands defers before the lock", (t) => {
  const fx = reviewOnly(t, correction);
  fx.defers(corrected(fx, { cap_decision: "land" }), "cap author scope");
});
