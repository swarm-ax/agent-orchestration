import assert from "node:assert/strict";
import test from "node:test";

import { applyEvent, decisionKey, project, replayView } from "./entry.ts";
import type { Observation, Operation, Snapshot } from "./model.ts";

type Journal = Parameters<typeof applyEvent>[0];
type Event = Parameters<typeof applyEvent>[2];

const now = 100;
const empty = (domain: string): Journal => ({ domain, revision: 0, events: [] });

function scenario(projectId: string, permitted: boolean): Snapshot {
  const operations: Operation[] = Array.from({ length: 16 }, (_, index) => ({
    id: String(index),
    item: "1",
    actor: "worker",
    priority: index,
    class: "protected",
    operation: "publish",
    verifiableTarget: [projectId, String(index), "commit"],
    permissionBoundary: [projectId, 10, 1],
    evidenceDigest: "evidence",
    policy: permitted ? { mode: "reserved", authority: "owner" } : { mode: "prohibited" },
  }));
  const ref = ["tracker", projectId, "issue", "1"] as const;
  return {
    plan: projectId,
    revision: "1",
    policyVersion: "1",
    items: [{ id: "1", state: "done", links: [{ ref, relation: "required" }] }],
    observation: {
      revision: "1",
      coverage: "complete",
      observedAtMs: 80,
      expiresAtMs: 200,
      samples: [{ ref, proof: { status: "open" } }],
    },
    operations,
    dispositions: [],
    dispositionAuthority: "owner",
    grants: [],
    decisions: [],
  };
}

function decision(plan: Snapshot, operation: Operation, version: number): Event {
  return {
    domain: plan.plan,
    id: `approval-${operation.id}-${version}`,
    version,
    kind: "decision",
    decision: {
      key: decisionKey(plan.plan, plan.policyVersion, operation),
      authority: "owner",
      expiresAtMs: 200,
      verdict: version % 2 === 0 ? "approved" : "revoked",
    },
  };
}

function observe(plan: Snapshot, version: number, coverage: Observation["coverage"]): Event {
  return {
    domain: plan.plan,
    id: `observation-${version}`,
    version,
    kind: "observation",
    observation: { ...plan.observation, coverage, revision: String(version) },
  };
}

function deliver(journal: Journal, events: readonly Event[]): Journal {
  let current = journal;
  for (const event of events) {
    const result = applyEvent(current, current.revision, event);
    assert.equal(result.ok, true);
    current = result.journal;
  }
  return current;
}

function view(plan: Snapshot, journal: Journal) {
  const durable = replayView(journal);
  return project(
    {
      ...plan,
      decisions: durable.decisions,
      observation: durable.observation ?? { ...plan.observation, coverage: "unavailable" },
    },
    now,
  );
}

void test("duplicate and out-of-order delivery converge across an outage and cursor loss", () => {
  const plan = scenario("project-a", true);
  const [action] = plan.operations;
  assert.ok(action);
  const fresh = observe(plan, 1, "complete");
  const outage = observe(plan, 2, "unavailable");
  const approval = decision(plan, action, 2);
  const revocation = decision(plan, action, 3);

  const serial = deliver(empty(plan.plan), [fresh, approval, outage, revocation]);
  const reordered = deliver(empty(plan.plan), [
    outage,
    revocation,
    approval,
    fresh,
    fresh,
    approval,
  ]);
  assert.deepEqual(reordered, serial);
  assert.deepEqual(view(plan, reordered), view(plan, structuredClone(serial)));
  assert.equal(view(plan, reordered).closure, null);
  assert.equal(view(plan, reordered).handoff.next, null);
  assert.equal(view(plan, empty(plan.plan)).handoff.next, null);

  const recovery = observe(plan, 3, "complete");
  const recovered = deliver(reordered, [recovery]);
  assert.equal(view(plan, recovered).handoff.next, null);
  assert.equal(view(plan, recovered).actions[0]?.reason, "revoked");

  const results = [
    [approval, "duplicate"],
    [{ ...approval, version: 4 }, "event_conflict"],
    [{ ...approval, domain: "project-b" }, "invalid_event"],
    [recovery, "revision_conflict"],
  ] as const;
  for (const [event, outcome] of results) {
    const result = applyEvent(reordered, 0, event);
    assert.equal(result.ok ? result.outcome : result.error, outcome);
    assert.equal(result.journal, reordered);
  }
});

void test("32 clients and 128 events converge through 50 restarts and revision retries", () => {
  const allowed = scenario("project-a", true);
  const prohibited = scenario("project-b", false);
  const plans = [allowed, prohibited];
  const events = [1, 2, 3, 4].flatMap((version) =>
    plans.flatMap((plan) => plan.operations.map((action) => decision(plan, action, version))),
  );
  const journals = new Map(plans.map((plan) => [plan.plan, empty(plan.plan)]));
  let restarts = 0;
  let conflicts = 0;
  let accepted = 0;
  const arrival = [4, 1, 3, 2].flatMap((version) =>
    events.filter((event) => event.version === version).reverse(),
  );
  for (const [index, event] of arrival.entries()) {
    let journal = journals.get(event.domain);
    assert.ok(journal);
    if (index < 50) {
      journal = structuredClone(journal);
      restarts += 1;
    }
    const attempted = applyEvent(journal, 0, event);
    if (!attempted.ok) {
      assert.equal(attempted.error, "revision_conflict");
      assert.equal(attempted.journal, journal);
      conflicts += 1;
    }
    const saved = attempted.ok ? attempted : applyEvent(journal, journal.revision, event);
    assert.equal(saved.ok, true);
    accepted += Number(saved.outcome !== "duplicate");
    const repeated = applyEvent(saved.journal, 0, event);
    assert.equal(repeated.ok && repeated.outcome, "duplicate");
    assert.equal(repeated.journal, saved.journal);
    journals.set(event.domain, saved.journal);
  }
  assert.deepEqual(
    { restarts, conflicts, accepted },
    { restarts: 50, conflicts: 126, accepted: 128 },
  );
  for (const plan of plans) {
    const journal = journals.get(plan.plan);
    assert.ok(journal);
    const matching = events.filter((event) => event.domain === plan.plan);
    assert.deepEqual(journal, deliver(empty(plan.plan), matching));
    assert.equal(replayView(journal).decisions.length, 16);

    const hydrated = deliver(journal, [observe(plan, 1, "complete")]);
    const result = view(plan, hydrated);
    const eligible = result.actions.filter((action) => action.class === "reuse_decision");
    assert.equal(eligible.length, plan === allowed ? 16 : 0);
    assert.equal(new Set(eligible.map((action) => action.key)).size, eligible.length);
    assert.equal(result.closure, null);
  }
});
