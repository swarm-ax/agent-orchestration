import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../review/report-text.ts";
import { planSession } from "./plan-session.ts";

type Session = NonNullable<ReturnType<typeof planSession>>;
type Projection = ReturnType<Parameters<Session["bind"]>[0]>;
const args = { plan_ref: "plan-x", write_receipt: "receipt" };
const unused = () => assert.fail("the publication started");
const ports = {
  locks: { publish: unused },
  stage: unused,
  realpath: unused,
  current: unused,
  inputs: unused,
  finalInputs: unused,
  checkDeadline: unused,
  deadline: () => undefined,
};
const clear = {
  kind: "inputs",
  cap: { decision: {} },
  unbound: false,
  findings: [],
  independent: [{}],
} as unknown as Projection;

void test("only a plan landing that writes a receipt has a session", () => {
  assert.equal(planSession({ plan_ref: "plan-x" }, ports), undefined);
  assert.equal(planSession({ write_receipt: "receipt" }, ports), undefined);
  assert.ok(planSession(args, ports));
});

for (const [name, found] of [
  ["a cap", { ...clear, cap: { decision: { decision: "ask" } } }],
  ["a later round without a range", { ...clear, unbound: true }],
  ["open findings", { ...clear, findings: [{}] }],
  ["no independent review", { ...clear, independent: [] }],
  ["a refused plan", { kind: "refused", action: "hold landing" }],
] as const)
  void test(`a projection with ${name} never starts a publication`, () => {
    const session = planSession(args, ports);
    assert.ok(session);
    session.watch("ledger", unused);
    session.pin(unused);
    session.bind(() => found as unknown as Projection);
    session.refresh([]);
    assert.throws(() => session.publish("receipt", "", unused), Defer);
  });

void test("a decision that never read the projection starts no publication", () => {
  const session = planSession(args, ports);
  assert.ok(session);
  session.watch("ledger", unused);
  session.pin(unused);
  session.bind(() => clear);
  assert.throws(() => session.publish("receipt", "", unused), Defer);
});

void test("an approving projection reaches the publisher", () => {
  const session = planSession(args, ports);
  assert.ok(session);
  session.watch("ledger", unused);
  session.pin(unused);
  session.bind(() => clear);
  assert.equal(session.refresh([]), true);
  assert.throws(() => session.publish("receipt", "", unused), {
    message: "the publication started",
  });
});
