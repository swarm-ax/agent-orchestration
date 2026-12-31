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

// `select` keeps only some events of the ledger, so an event it drops is never read.
void test("select reads a runtime-evidence row that decides or has a malformed identity", async (t) => {
  const { answers } = box(t);
  const plain: Row = { ...friction, event: "runtime-evidence" };
  assert.deepEqual(await answers([plain]), await answers([]));
  // A verified identity was never read: another repository of the same name changes nothing.
  for (const extra of [{ ref_identity: proven }, { ref_identity: proven, decision: "x" }])
    assert.deepEqual((await answers([{ ...plain, ...extra }])).select, (await answers([])).select);
  for (const extra of [
    { decision: "final-review" },
    { supersedes: "one" },
    { ref_identity: { ...unverified, version: 2 } },
    { ref_identity: { ...unverified, proof: {} } },
  ])
    refused("select", (await answers([{ ...plain, ...extra }])).select);
});

/** What decides a charge, an exemption or a correction on another row (architect, #908). */
const DECIDING = [
  "approval",
  "authorized_exception",
  "candidate_parent",
  "candidate_sha256",
  "charge_v1",
  "moved_from",
  "rehomed_from",
  "waiver",
];
for (const key of DECIDING)
  void test(`an unverified observation with ${key} is read like every row`, () => {
    assert.ok(!observationOnly({ ...friction, [key]: "x" }));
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
