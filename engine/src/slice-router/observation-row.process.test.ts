// A `friction` row under an identity no one proved is not a review: at the cap it changes no answer,
// without Python, while an unproven review row still holds (#908, live on #3269).
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { cleanRow, makeRepoFixture } from "../commands/landing/node-compositor-fixture.test.ts";
import { observationOnly } from "../commands/shared/observation-row.ts";
import { runNodePorted } from "./wire-node.ts";

type Row = Record<string, unknown>;
const target = "github.com/org/demo#7";
const CAPPED = "action: run orch.py review-round --cap ";

type Answer = { code: number | undefined; text: string } | undefined;
/** A call without Python that admits nothing: a hold, or the refusal of a `dispatch-check`
 * observation, whose identity doubts the engine leaves to Python. */
function refused(name: string, answer: Answer): void {
  const text = answer?.text ?? "";
  if (name === "dispatch-check" && text.startsWith("error: an observation records a gate\n"))
    return assert.equal(answer?.code, 1, text);
  assert.equal(answer?.code, 3, name + text);
  assert.ok(text.startsWith("action: hold "), name + text);
}
const unverified = {
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id: "7",
  claim: "",
};
const proven = {
  version: 1,
  kind: "pr",
  authority: "github.com",
  repo_path: "org/demo",
  item_id: "7",
  proof: { fetch: "github.com/org/demo" },
};
const friction: Row = {
  event: "friction",
  repo: "demo",
  ref: "#7",
  note: "n",
  ref_identity: unverified,
};
const POLICY =
  "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n" +
  '- Review-options: {"max_rounds":3,"round_counting":"review"}\n';

/** Three rounds of the pull request's own, and each call without Python over that ledger. */
function box(t: TestContext) {
  const fx = makeRepoFixture(POLICY);
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  // The default ledger sits beside the assets, so no call names one.
  const ledger = join(dirname(fx.assets), "ledger.jsonl");
  const env = { ...fx.env, AGENT_ORCHESTRATION_ASSETS: fx.assets, AO_ALLOW_PYTHON: "0" };
  const round = (run: string): Row => ({
    ...cleanRow(target, fx.base, fx.head, run),
    implementer: "alpha",
    reviewer: "codex:gpt-6-2-sol",
    ref_identity: proven,
  });
  const common = ["--ref", target, "--assets", fx.assets, "--repo-dir", fx.repo];
  const span = ["--base", fx.base, "--head", fx.head];
  const pool = "claude:claude-sonnet-5-5,codex:gpt-6-2-sol";
  const observed = join(fx.dir, "observed.json");
  const commands: Record<string, readonly string[]> = {
    "dispatch-check": [
      "dispatch-check",
      "--role",
      "reviewer",
      "--harness",
      "t3",
      "--expected",
      "codex:gpt-6-2-sol@high",
      "--observed",
      observed,
      ...common,
    ],
    "land-check": ["land-check", "--risk", "low", ...span, ...common],
    select: [
      "select",
      "--role",
      "reviewer",
      "--risk",
      "low",
      "--complexity",
      "standard",
      "--run-id",
      "turn",
      "--available",
      pool,
      "--implementer",
      "claude-opus-5-5",
      ...common,
    ],
    "review-round": [
      "review-round",
      "--result",
      "clean",
      "--run-id",
      "next",
      "--evidence",
      "diff-ok",
      ...span,
      ...common,
    ],
  };
  const seen = {
    providerInstanceId: "codex",
    model: "gpt-6-2-sol",
    childRunId: "run-1",
    options: [{ id: "effort", value: "high" }],
  };
  writeFileSync(observed, JSON.stringify(seen));
  const cap: Row = {
    event: "review-cap",
    repo: "demo",
    ref: target,
    base: fx.base,
    head: fx.head,
    decision: "final-review",
    ts: "2026-12-25T11:00:00Z",
  };
  async function answers(extra: readonly Row[]) {
    const rows = [round("one"), round("two"), round("three"), ...extra];
    const text = rows.map((row) => JSON.stringify(row) + "\n").join("");
    const out: Record<string, { code: number | undefined; text: string }> = {};
    for (const [name, argv] of Object.entries(commands)) {
      writeFileSync(ledger, text);
      let printed = "";
      const code = await runNodePorted(argv, {
        defaultEngine: "ts",
        allowPython: false,
        cwd: fx.repo,
        env,
        stdout: (chunk) => (printed += chunk),
        stderr: (chunk) => (printed += chunk),
        follow: new Map(),
        beforeRun: () => ({ status: "run", argv: [...argv], pythonPrefix: undefined }),
      });
      out[name] = { code, text: printed };
    }
    return out;
  }
  return { answers, round, cap };
}

void test("an unverified friction row changes no answer at the cap", async (t) => {
  const { answers, cap } = box(t);
  const without = await answers([]);
  assert.deepEqual(without["land-check"]?.code, 0, without["land-check"]?.text);
  assert.ok(without.select?.text.startsWith(CAPPED) === true, without.select?.text);
  assert.ok(
    without["review-round"]?.text.startsWith(CAPPED) === true,
    without["review-round"]?.text,
  );
  assert.deepEqual(await answers([friction]), without);
  assert.deepEqual(await answers([{ ...friction, repo: "elsewhere" }]), without);
  assert.deepEqual(await answers([cap, friction]), await answers([cap]));
});

void test("an unverified review row, or a friction row that decides, still holds", async (t) => {
  const { answers, round } = box(t);
  const review = { ...round("unproven"), ref: "#7", ref_identity: unverified };
  const read = [
    { blocking: true },
    { pin: true },
    { decision: "final-review" },
    { carb_decision: "redesign-required" },
    { supersedes: "one" },
    { invalidates: "one" },
    { ref_identity: { ...unverified, version: 2 } },
  ].map((extra): Row => ({ ...friction, ...extra }));
  for (const row of [review, ...read])
    for (const [name, answer] of Object.entries(await answers([row]))) refused(name, answer);
});

// `select` keeps only some events of the ledger, so an event it drops is never read.
void test("select reads a runtime-evidence row that decides or has a malformed identity", async (t) => {
  const { answers } = box(t);
  const plain: Row = { ...friction, event: "runtime-evidence" };
  assert.deepEqual(await answers([plain]), await answers([]));
  for (const extra of [
    { decision: "final-review" },
    { supersedes: "one" },
    { ref_identity: { ...unverified, version: 2 } },
    { ref_identity: { ...unverified, proof: {} } },
  ])
    refused("select", (await answers([{ ...plain, ...extra }])).select);
});

void test("only an unverified observation without a control is passed over", () => {
  assert.ok(observationOnly(friction));
  assert.ok(
    observationOnly(
      new Map(Object.entries({ ...friction, ref_identity: new Map(Object.entries(unverified)) })),
    ),
  );
  for (const row of [
    { ...friction, event: "review-round" },
    { ...friction, event: "review-cap" },
    { ...friction, event: "implementation" },
    { ...friction, event: "select" },
    { ...friction, ref_identity: proven },
    { ...friction, ref_identity: undefined },
    { ...friction, result: "findings" },
    { ...friction, cap_decision: "land" },
    { ...friction, author_conflict: true },
    { ...friction, linked_issues: [target] },
    { ...friction, decision: "final-review" },
    { ...friction, carb_decision: "redesign-required" },
    { ...friction, supersedes: "one" },
    { ...friction, invalidates: "one" },
    { ...friction, ref_identity: { ...unverified, version: 2 } },
    { ...friction, ref_identity: { ...unverified, item_kind: "other" } },
    { ...friction, ref_identity: { ...unverified, item_id: 7 } },
    { ...friction, ref_identity: { ...unverified, claim: undefined } },
    { ...friction, ref_identity: { ...unverified, proof: {} } },
    { ...friction, ref_identity: { version: 1, kind: "unverified" } },
  ])
    assert.ok(!observationOnly(row), JSON.stringify(row));
});
