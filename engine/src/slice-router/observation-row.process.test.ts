// A `friction` row under an identity no one proved is not a review: at the cap it changes no answer,
// without Python, while an unproven review row still holds (#908, live on #3269).
import assert from "node:assert/strict";
import { test } from "node:test";

import { observationOnly } from "../commands/shared/observation-row.ts";
import { box, friction, proven, target, unverified, type Row } from "./observation-box.test.ts";

const CAPPED = "action: run orch.py review-round --cap ";

type Answer = { code: number | undefined; text: string } | undefined;
/** A call without Python that admits nothing: a hold, a refusal to answer a call left to Python,
 * or the refusal of a `dispatch-check` observation. */
function refused(name: string, answer: Answer): void {
  const text = answer?.text ?? "";
  if (name === "dispatch-check" && text.startsWith("error: an observation records a gate\n"))
    return assert.equal(answer?.code, 1, text);
  if (text.includes(`this orch ${name} call is not ported to the engine`))
    return assert.equal(answer?.code, 1, name + text);
  assert.equal(answer?.code, 3, name + text);
  assert.ok(text.startsWith("action: hold "), name + text);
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
    { waiver: "x" },
    { ref_identity: { ...unverified, version: 2 } },
  ].map((extra): Row => ({ ...friction, ...extra }));
  for (const row of [review, ...read])
    for (const [name, answer] of Object.entries(await answers([row]))) refused(name, answer);
});

// Independent inventory from #3345. A control is significant even when its value is false.
const DECIDING = [
  "base",
  "head",
  "old_base",
  "old_head",
  "delta_from",
  "approval",
  "authorized_exception",
  "candidate_parent",
  "candidate_sha256",
  "charge_v1",
  "moved_from",
  "rehomed_from",
  "waiver",
  "amendment_of",
  "amends",
  "author_conflict",
  "blocking",
  "cap_decision",
  "carb_decision",
  "decision",
  "disappearing_obligation",
  "disputed_authorship",
  "findings",
  "invalidates",
  "linked_issues",
  "obligation",
  "obligations",
  "parent_conflict",
  "parent_digest",
  "parent_row_id",
  "pin",
  "pinned",
  "ref_shadow",
  "result",
  "supersedes",
];
for (const event of [
  "friction",
  "failure",
  "stalled-tick",
  "board-nudge",
  "runtime-evidence",
  "report",
  "filing",
  "retro-upstream",
])
  void test(`only a control-free ${event} can be passed over by identity admission`, () => {
    const row = { ...friction, event };
    assert.ok(observationOnly(row));
    for (const key of DECIDING) assert.ok(!observationOnly({ ...row, [key]: false }), key);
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

void test("foreign observations with the reviewed range cannot authorize a pass or a write", async (t) => {
  const { calls, cap } = box(t);
  const row = { ...friction, repo: "elsewhere", base: cap["base"], head: cap["head"] };
  const answers = await calls(2, [row]);
  for (const name of ["land-check", "review-round", "dispatch-check"]) {
    const answer = answers[name];
    assert.ok(answer !== undefined);
    refused(name, { code: answer.exit ?? undefined, text: answer.stdout + answer.stderr });
    assert.equal(answer.wrote, "", name);
  }
});
