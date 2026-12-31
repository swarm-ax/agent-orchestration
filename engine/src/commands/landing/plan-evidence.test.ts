// Route | Answer | Defer | Forbidden
// Bound + forge | ordered projection | unsupported history on either side | lock, write, adapter
// Replacement | fresh projection | changed or ambiguous binding | reuse of prior evidence
// Observation | same repository only | other repository or proof | hiding a move
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Entry } from "../review/ledger-read.ts";
import { Defer } from "../review/report-text.ts";
import { isDict, pyJsonLoads } from "./forge/py-json.ts";
import { outsidePlan } from "./plan-identity.ts";
import { planRefusal } from "./plan-overlap.ts";
import { requireExactPlan } from "./plan-ref.ts";
import type { LandingPolicy } from "./policy.ts";

const base = "a".repeat(40),
  head = "b".repeat(40),
  older = "c".repeat(40);
const target = "github.com/org/demo#7",
  label = "plan_x";
const policy = {
  ref: target,
  repo: "demo",
  names: new Set(["demo"]),
  aliases: new Map(),
  legacyItem: null,
} as unknown as LandingPolicy;
const proof = {
  version: 1,
  kind: "pr",
  authority: "github.com",
  repo_path: "org/demo",
  item_id: "7",
  proof: { fetch: "github.com/org/demo" },
};
type Raw = Record<string, unknown>;
function entries(rows: Raw[]): Entry[] {
  return rows.map((r, i) => {
    const row = pyJsonLoads(JSON.stringify({ repo: "demo", ref: label, ...r }));
    assert.ok(isDict(row));
    return [i, row];
  });
}
const impl = { event: "implementation", base, head, role: "implementer", model: "author" };
const round = { event: "review-round", base, head, dirty: false, result: "clean", run_id: "r" };
const forge = { ref: target, ref_identity: proof };
function project(rows: Raw[], links: string[] = []) {
  const result = planRefusal(
    { ref: target, target, base, head, plan_ref: label },
    "demo",
    entries(rows),
    {
      aliases: new Map(),
      links,
      repoDir: ".",
      catalog: "catalog",
      ledger: "ledger",
      git: (args) => {
        assert.deepEqual(args, ["remote", "get-url", "--", "origin"]);
        const text = "https://github.com/org/demo.git";
        return { text, code: 0, stdout: text, stderr: "", stdoutBytes: new Uint8Array() };
      },
    },
  );
  assert.ok(result !== null && typeof result !== "string");
  return result;
}

for (const [name, side] of [
  ["bound", {}],
  ["forge", forge],
] as const) {
  void test(name + " keeps author, selection, cap and other-base evidence on replay", () => {
    const initial = project([impl, round]);
    const updated = initial.replay(
      entries([
        impl,
        round,
        { ...round, ...side, base: older, run_id: "old" },
        { event: "complete", role: "implementer", worker_run: "r", ...side },
        { event: "select-floor", role: "reviewer", complexity: "high", ...side },
        { event: "review-cap", decision: "ask", ...side },
      ]),
    );
    assert.deepEqual(
      updated.cap.rounds.map((r) => r.run_id),
      ["r", "old"],
    );
    assert.equal(updated.cap.decision.decision, "ask");
    assert.deepEqual([...updated.readAuthors(policy).runs], ["r"]);
    assert.equal(updated.readAuthors(policy).selections[0]?.get("complexity"), "high");
    assert.equal(updated.readAuthors(policy).authorFor(base, head).model, "author");
    assert.equal(initial.cap.rounds.length, 1);
    assert.equal(initial.readAuthors(policy).runs.size, 0);
  });
  void test(name + " checks every historical round before deduplication", () => {
    for (const bad of [
      { dirty: true },
      { base: null },
      { base: undefined },
      { base: older.toUpperCase() },
      { head: head + " " },
      { unexecuted: ["tests"] },
      { adjudication_ids: ["a"] },
      { candidate_sha256: "x" },
      { scope: "range-diff" },
      { run_id: " " },
      { resolves: [7] },
      { _adjudications: [] },
    ]) {
      assert.throws(
        () => project([{ ...round, base: older, ...side, ...bad }, impl, round]),
        Defer,
      );
    }
  });
}
void test("replay rebinds by digest and retains the effective live proof", () => {
  const projected = project([impl, round], ["github.com/org/demo#1"]);
  assert.throws(() => projected.replay(entries([{ ...impl, model: "other" }, round])), Defer);
  assert.throws(() => projected.replay(entries([impl, round, impl, round])), Defer);
  assert.throws(
    () => project([impl, round], ["github.com/org/demo#1", "github.com/org/demo#ABC-7"]),
    Defer,
  );
});
void test("writer friction may name any item of the same proved repository", () => {
  const row = (repo_path: string, fetch: string) => {
    const [entry] = entries([
      {
        event: "friction",
        ref: "github.com-org-demo#55",
        ref_identity: {
          ...proof,
          item_id: "55",
          repo_path,
          proof: { fetch },
        },
      },
    ]);
    assert.ok(entry);
    return entry[1];
  };
  assert.ok(outsidePlan(row("org/demo", "github.com/org/demo"), target));
  assert.throws(() => outsidePlan(row("org/demo", "github.com/other/demo"), target), Defer);
  assert.throws(() => outsidePlan(row("other/demo", "github.com/other/demo"), target), Defer);
});

void test("observation controls and conflicting receipts never disappear on replay", () => {
  const initial = project([impl, round]);
  const observed = {
    event: "report",
    ref_identity: { version: 1, kind: "unverified", item_kind: "unknown", claim: "", item_id: "7" },
  };
  assert.throws(() => initial.replay(entries([impl, round, observed])), Defer);
  assert.throws(
    () => initial.replay(entries([impl, round, { ...observed, blocking: true }])),
    Defer,
  );
  const conflicting = initial.replay(
    entries([impl, round, { ...impl, ...forge, model: "different" }]),
  );
  assert.throws(() => conflicting.readAuthors(policy).authorFor(base, head), {
    message: "reconcile conflicting scope author receipts for the current range",
  });
  assert.throws(
    () =>
      initial.replay(
        entries([
          impl,
          round,
          {
            ...round,
            component: "skill:agent-orchestration",
            event: "review-cap",
            decision: "ask",
          },
        ]),
      ),
    Defer,
  );
});

void test("exact binding and replay reject uncertain rows even without controls", () => {
  const initial = project([impl, round]);
  const plain = [impl, round].map((r) => ({ ...r, ref: "plan-x" }));
  const check = (extra: Raw[]) =>
    requireExactPlan(entries([...plain, ...extra]), policy, base, head, "plan-x");
  check([]);
  for (const event of ["report", "friction", "retro-upstream"]) {
    const row = {
      event,
      ref: "7",
      ref_identity: {
        version: 1,
        kind: "unverified",
        item_kind: "unknown",
        item_id: "7",
        claim: "",
      },
    };
    assert.throws(() => check([row]), Defer);
    assert.throws(() => initial.replay(entries([impl, round, row])), Defer);
  }
  for (const ref of ["plan-x", "github.com-org-demo#55", null]) {
    const row = { event: "friction", ref, ref_identity: proof };
    assert.throws(() => check([row]), Defer);
    assert.throws(() => initial.replay(entries([impl, round, row])), Defer);
  }
});
