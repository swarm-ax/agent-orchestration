// The gate invariants of `tests/test_gate_contract.py` that outlive the Python dataclasses.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

import { checkFinalReview } from "../review/final-review.ts";
import { disjointFrom, sameRefProjects } from "../review/foreign-rows.ts";
import { ordinaryBudget, reviewOutcome } from "../review/outcome.ts";
import { capOrch } from "./cap-recovery.ts";
import { evaluateReplacementLanding, projectCapSlot } from "./cap-replacement.ts";
import { checkCapIdentities } from "./cap-state.ts";
import { foreignRows } from "./foreign-row.ts";

const [base, head] = ["a".repeat(40), "b".repeat(40)];
const options = { max_rounds: 3, round_counting: "patch", after_cap_blocking: ["security"] };
const outcome = (row: object, round: number) =>
  reviewOutcome({ ...row }, round, options as unknown as Parameters<typeof reviewOutcome>[2]);
const ctx = { a: {}, root: "", repo: "demo", ref: "PR-17", resolveFamily: () => "openai" };
const capRow = { decision: "final-review", cycle: "c1", base, head, worker_run: "run-final" };
const slot = (caps: object[], rounds: object[]) =>
  projectCapSlot({
    caps: caps as Parameters<typeof projectCapSlot>[0]["caps"],
    rounds: rounds as Parameters<typeof projectCapSlot>[0]["rounds"],
    base,
    head,
    obligationOpen: true,
    resolveFamily: ctx.resolveFamily,
  });
const final = (extra: object) =>
  checkFinalReview(
    {
      run_id: "run-final",
      role: "reviewer",
      provider: "openai",
      model: "gpt-5",
      effort: "high",
      base,
      head,
      dirty: false,
      ...extra,
    },
    { ...capRow, decision: "final-review" },
    null,
    () => "cap",
    () => "retry",
  );
const closed = { kind: "decided", cap_decision: "close-and-redesign" };

void test("stop survives a clean update and missing answers", () => {
  const close = { decision: "close-and-redesign" };
  const projected = slot([close, capRow], [{ run_id: "run-final", base, head, result: "clean" }]);
  assert.equal(projected.state, "closed");
  const landing = evaluateReplacementLanding(projected, ctx);
  assert.equal(landing.kind, "hold");
  assert.equal("code" in landing && landing.code, "close-and-redesign");
  assert.equal(outcome({ result: "clean", cap_decision: "close-and-redesign" }, 0), "redesign");
});

void test("a final stop precedes budget denial", () => {
  assert.equal(ordinaryBudget([], { ...options, max_rounds: 1 }).capped, false);
  const stop = { result: "clean", cap_decision: "close-and-redesign" };
  for (const round of [0, 3, 9]) assert.equal(outcome(stop, round), "redesign");
  const spent = slot([capRow], [{ run_id: "run-final", base, head, ...stop }]);
  assert.equal(spent.state, "closed");
});

void test("a final finding stops from the observed verdict", () => {
  assert.deepEqual(final({ result: "regression" }), closed);
  assert.deepEqual(final({ result: "findings", finding_classes: { security: 1 } }), closed);
  assert.deepEqual(final({ result: "findings", finding_classes: { "follow-up": 1 } }), {
    kind: "decided",
    cap_decision: "land",
  });
});

void test("the budget rejects an invalid spend or limit", () => {
  const rejects = (limit: unknown, why: string) =>
    assert.throws(
      () => ordinaryBudget([], { ...options, max_rounds: limit } as never),
      (error: Error) => error.message.includes(why),
    );
  for (const limit of [0, -1]) rejects(limit, "repair");
  for (const limit of [1.5, "3", undefined]) rejects(limit, "limit");
  // Spend is counted from rows, never supplied, so it cannot go negative.
  assert.deepEqual(ordinaryBudget([], options as never), { count: 0, remaining: 3, capped: false });
});

const history = () => [];
const aliases = new Map([["old-demo", "demo"]]);
const localRow = (namespace: string) =>
  new Map<string, unknown>([
    ["event", "review-round"],
    ["repo", "other"],
    ["ref", "task"],
    [
      "ref_identity",
      new Map(Object.entries({ version: 1, kind: "local", namespace, local_id: "task" })),
    ],
  ]);
const onlyDisjoint = (row: Map<string, unknown>) => {
  const projects = sameRefProjects("task", aliases);
  projects.add(row, "other");
  return projects.onlyDisjoint("demo", history);
};

void test("a conflicting identity cannot become positive proof", () => {
  assert.equal(onlyDisjoint(localRow("other")), true);
  assert.equal(onlyDisjoint(localRow("demo")), false);
});

void test("identity cells keep same and unresolved rows, and skip only distinct ones", () => {
  const policy = {
    ref: "github.com/org/demo#17",
    repo: "demo",
    names: new Set(["demo"]),
    aliases,
    legacyItem: null,
  } as unknown as Parameters<typeof foreignRows>[1];
  const skips = foreignRows({ base, head, ref: policy.ref }, policy, []);
  const row = (ref: string, extra: [string, unknown][] = []) =>
    new Map<string, unknown>([["event", "review-round"], ["repo", "demo"], ["ref", ref], ...extra]);
  const skipped = (ref: string, itemId?: string) =>
    skips(
      row(
        ref,
        itemId === undefined ? [] : [["ref_identity", new Map([["item_id", itemId]])]],
      ) as never,
    );
  assert.equal(skipped("#17"), false); // same
  assert.equal(skipped("#9999"), true); // distinct
  assert.equal(skipped("#9999", "17"), false); // unresolved: the witness names the target
  assert.equal(skipped("#9999", "%31%37"), false); // unresolved: unreadable witness
  assert.equal(disjointFrom("old-demo", "demo", aliases, history), false);
  assert.equal(disjointFrom("other", "demo", aliases, history), true);
});

void test("a controlling join cannot clear even with zero spend", () => {
  const foreign = { run_id: "run-other", base, head, dirty: false, result: "clean" };
  const projected = slot([capRow], [foreign]);
  assert.equal(projected.state, "initial-pending");
  assert.equal(evaluateReplacementLanding(projected, ctx).kind, "hold");
  assert.equal(onlyDisjoint(localRow("demo")), false);
});

const sh = (command: string) =>
  execFileSync("sh", ["-c", `printf '%s\\0' ${command}`], { encoding: "utf8" }).split("\0");

void test("project labels round trip as data", () => {
  for (const label of ["Example Project", "Team's project", 'Project "A"; beta']) {
    checkCapIdentities([label]);
    assert.ok(sh(capOrch({ ...ctx, repo: label }, "select", "--x")).includes(label), label);
  }
});

void test("empty or control data is invalid", () => {
  const values = ["", "  ", "a\nb", "a\x00b", "x\x7f", "a\x80b", "a\x85b"];
  for (const value of [...values, "a\u2028b", "a\u2029b", "a\u202eb", "a\ud800b"])
    assert.throws(
      () => checkCapIdentities(["demo", value]),
      (error: Error) => error.message.includes("cap identity"),
      JSON.stringify(value),
    );
});
