// Reviews of several ranges answered natively on `--ref` without `--target` (#617 C1-B5c).
import { test } from "node:test";

import { findings, ref } from "./full-range-fixture.process.test.ts";
import { cleanRow } from "./node-compositor-fixture.test.ts";
import { reviewOnly, type Row } from "./review-only-ranges-fixture.test.ts";

for (const resolved of [true, false])
  void test("a clean delta after findings, resolved=" + String(resolved), (t) => {
    const fx = reviewOnly(t);
    const head = fx.commit("fix");
    const delta = { ...fx.first, head, run_id: "two", delta_from: fx.head };
    const rows = [{ ...fx.first, ...findings }, resolved ? { ...delta, resolves: ["one"] } : delta];
    fx.parity(rows, resolved ? 0 : 3, resolved ? "land now" : "--resolves one");
  });

void test("a delta on a delta after findings", (t) => {
  const fx = reviewOnly(t);
  const two = fx.commit("fix");
  const three = fx.commit("more");
  const rows = [
    { ...fx.first, ...findings },
    { ...fx.first, head: two, run_id: "two", delta_from: fx.head, resolves: ["one"] },
    { ...fx.first, head: three, run_id: "three", delta_from: two },
  ];
  fx.parity(rows, 0, "land now");
});

void test("a delta across an unreviewed merge names the row's own ref", (t) => {
  const fx = reviewOnly(t, { chain_automatic_merges: false });
  fx.git("checkout", "-qb", "side");
  const side = fx.commit("side");
  fx.git("checkout", "-q", "feat");
  fx.commit("main");
  fx.git("merge", "-q", "--no-ff", side, "-m", "merge");
  const delta = { head: fx.commit("fix"), run_id: "two", delta_from: fx.head, resolves: ["one"] };
  const rows = [
    { ...fx.first, ...findings },
    { ...fx.first, ...delta },
  ];
  fx.parity(rows, 3, `--ref '${ref}' --base`);
});

void test("a full review with resolutions supersedes findings on an earlier head", (t) => {
  const fx = reviewOnly(t);
  const full = { ...cleanRow(ref, fx.base, fx.commit("fix"), "two"), role: "reviewer" };
  fx.parity([{ ...fx.first, ...findings }, full], 0, "land now");
});

for (const repeated of [false, true])
  void test("a rebase that keeps the patch, reviewed again=" + String(repeated), (t) => {
    const fx = reviewOnly(t);
    fx.git("checkout", "-q", "--detach", fx.base);
    const base = fx.commit("upstream");
    fx.git("cherry-pick", fx.head);
    const again = cleanRow(ref, base, fx.git("rev-parse", "HEAD"), "two");
    const rows = repeated ? [fx.first, again] : [fx.first];
    fx.parity(rows, 0, "review evidence: equivalent patch", { base });
  });

void test("a rebase keeps the open findings of its patch", (t) => {
  const fx = reviewOnly(t);
  fx.git("checkout", "-q", "--detach", fx.base);
  const base = fx.commit("upstream");
  fx.git("cherry-pick", fx.head);
  fx.parity([{ ...fx.first, ...findings }], 3, "review findings: one", { base });
});

void test("a review of an earlier head asks for the delta", (t) => {
  const fx = reviewOnly(t);
  fx.commit("more");
  fx.parity([fx.first], 3, "--delta-from " + fx.head);
  fx.parity([{ ...fx.first, ...findings }], 3, "--resolves one");
});

/** Two spent rounds on the first head, then a final review of the fixed head. */
function capped(fx: ReturnType<typeof reviewOnly>, decision: string, verdict?: Row): Row[] {
  const head = fx.commit("fix");
  const round = { ...fx.first, ...findings, implementer: "alpha" };
  const cap = { event: "review-cap", repo: "demo", ref, base: fx.base, head, decision };
  const rows: Row[] = [
    { ...round, run_id: "run1" },
    { ...round, run_id: "run2" },
  ];
  rows.push({ ...cap, ts: "2026-12-25T11:00:00Z", worker_run: "final" });
  if (verdict === undefined) return rows;
  const final = { ...fx.first, head, run_id: "final", implementer: "alpha", role: "reviewer" };
  return [...rows, { ...final, ...verdict }];
}

void test("a final land on a later head lands", (t) => {
  const fx = reviewOnly(t, { max_rounds: 2 });
  fx.parity(capped(fx, "final-review", { cap_decision: "land" }), 0, "land now");
});

for (const decision of ["ask", "close-and-redesign", "final-review"])
  void test("a cap over earlier heads holds without a verdict: " + decision, (t) => {
    const fx = reviewOnly(t, { max_rounds: 2 });
    fx.parity(capped(fx, decision), 3, "review-round --cap ");
  });

void test("a final verdict of close-and-redesign on a later head holds", (t) => {
  const fx = reviewOnly(t, { max_rounds: 2 });
  const verdict = { ...findings, cap_decision: "close-and-redesign" };
  fx.parity(capped(fx, "final-review", verdict), 3, "--close-and-redesign");
});

void test("a final land asks for the update chain after a rebase", (t) => {
  const fx = reviewOnly(t, { max_rounds: 2 });
  const rows = capped(fx, "final-review", { cap_decision: "land" });
  const [first, last] = [fx.head, fx.git("rev-parse", "HEAD")];
  fx.git("checkout", "-q", "--detach", fx.base);
  const base = fx.commit("upstream");
  fx.git("cherry-pick", first, last);
  fx.parity(rows, 3, `--final-review --repo demo --ref '${ref}'`, { base });
});
