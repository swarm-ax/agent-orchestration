import assert from "node:assert/strict";
import test from "node:test";

import { checkClosure, decisionKey, project } from "./entry.ts";
import type { Operation, Proof, Ref, Snapshot } from "./model.ts";

const clock = 100;
const ref = (id: string): Ref => ["tracker", "project", "issue", id];

function snapshot(ids: readonly string[] = ["1"]): Snapshot {
  return {
    plan: "project/plan",
    revision: "1",
    policyVersion: "1",
    items: ids.map((id) => ({
      id,
      state: "done",
      links: [{ ref: ref(id), relation: "required" }],
    })),
    observation: {
      revision: "observation",
      coverage: "complete",
      observedAtMs: 90,
      expiresAtMs: 200,
      samples: ids.map((id) => ({ ref: ref(id), proof: { status: "open" } })),
    },
    dispositions: [],
    dispositionAuthority: "scope-owner",
    grants: [],
    decisions: [],
    operations: [],
  };
}

function operation(id: string, item = "1", overrides: Partial<Operation> = {}): Operation {
  return {
    id,
    item,
    actor: "worker",
    priority: 0,
    class: "routine",
    operation: id,
    verifiableTarget: ["project", item, "commit-a"],
    permissionBoundary: ["project", 10, 1],
    evidenceDigest: "evidence",
    policy: { mode: "granted" },
    ...overrides,
  };
}

function grant(plan: Snapshot, action: Operation) {
  return {
    key: decisionKey(plan.plan, plan.policyVersion, action),
    authority: action.actor,
    expiresAtMs: 160,
  };
}

function withProof(plan: Snapshot, proof: Proof): Snapshot {
  return {
    ...plan,
    observation: {
      ...plan.observation,
      samples: plan.observation.samples.map((sample) => ({ ...sample, proof })),
    },
  };
}

void test("done omnibus rows expand every ref and preserve scope distinctions", () => {
  const ids = ["1141", "1142", "1143", "1144", "1145", "1146", "1147", "1148", "1149"];
  const plan = snapshot(ids);
  const action = operation("resume", "omnibus");
  const result = project(
    {
      ...plan,
      items: [
        {
          id: "omnibus",
          state: "done",
          links: [
            ...ids.map((id) => ({ ref: ref(id), relation: "required" as const })),
            { ref: ref("dependency"), relation: "dependency" },
            { ref: ref("note"), relation: "informational" },
          ],
        },
      ],
      observation: {
        ...plan.observation,
        samples: [
          ...ids.map((id, index) => ({
            ref: ref(id),
            proof: { status: index < 4 ? ("completed" as const) : ("open" as const) },
          })),
          { ref: ref("dependency"), proof: { status: "completed" } },
        ],
      },
      operations: [action],
      grants: [grant(plan, action)],
    },
    clock,
  );
  assert.deepEqual(
    result.handoff.unresolved.map(({ ref: identity }) => identity[3]),
    ids.slice(4),
  );
  assert.equal(result.handoff.next?.operation, "resume");
  assert.deepEqual(result.handoff.questions, []);
  assert.equal(result.closure, null);

  const ambiguous = project(
    { ...plan, items: [{ id: "legacy", state: "done", links: [{ ref: ref("1141") }] }] },
    clock,
  );
  assert.equal(ambiguous.obligations[0]?.evidence, "ambiguous_link");
  assert.equal(ambiguous.closure, null);
});

void test("handoff reconstructs pending work after worker exit and compaction", () => {
  const plan = snapshot(["609", "621", "622"]);
  const action = operation("resume", "621");
  const current = { ...plan, operations: [action], grants: [grant(plan, action)] };
  const restored = structuredClone(current);
  const result = project(restored, clock);
  assert.deepEqual(result.handoff, project(current, clock).handoff);
  assert.deepEqual(
    result.handoff.pending.map(({ item }) => item),
    ["609", "621", "622"],
  );
  assert.equal(result.handoff.next?.item, "621");
  assert.deepEqual(result.handoff.questions, []);
  assert.equal(result.closure, null);
});

void test("closure compares plan, obligations and observation and rechecks positive evidence", () => {
  const plan = withProof(snapshot(), {
    status: "merged",
    target: ["project", "main"],
    commit: "merged-a",
  });
  const integrated: Snapshot = {
    ...plan,
    items: [
      {
        id: "1",
        state: "done",
        links: [{ ref: ref("1"), relation: "required", integration: ["project", "main"] }],
      },
    ],
  };
  const expected = project(integrated, clock).closure;
  assert.ok(expected);
  assert.deepEqual(checkClosure(integrated, expected, clock), { ok: true });
  const cases: readonly [Snapshot, number, string][] = [
    [integrated, 200, "closure_unverified"],
    [
      { ...integrated, observation: { ...integrated.observation, coverage: "partial" } },
      clock,
      "closure_unverified",
    ],
    [withProof(integrated, { status: "open" }), clock, "closure_unverified"],
    [withProof(integrated, { status: "closed_unmerged" }), clock, "closure_unverified"],
    [withProof(integrated, { status: "completed" }), clock, "closure_unverified"],
    [
      withProof(integrated, { status: "merged", target: ["project", "other"], commit: "merged-a" }),
      clock,
      "closure_unverified",
    ],
    [{ ...integrated, revision: "2" }, clock, "stale_plan"],
    [
      { ...integrated, observation: { ...integrated.observation, revision: "new" } },
      clock,
      "changed_observation",
    ],
    [plan, clock, "changed_obligations"],
  ];
  for (const [candidate, now, error] of cases) {
    const before = structuredClone(candidate);
    assert.deepEqual(checkClosure(candidate, expected, now), { ok: false, error });
    assert.deepEqual(candidate, before);
  }
});

void test("terminal dispositions and duplicates require positive, scoped proof", () => {
  const plan = snapshot();
  for (const proof of [
    { status: "not_planned" },
    { status: "duplicate" },
    { status: "duplicate", successor: ref("1") },
    { status: "duplicate", successor: ref("missing") },
  ] satisfies readonly Proof[]) {
    const unresolved = withProof(plan, proof);
    const [entry] = project(unresolved, clock).obligations;
    assert.ok(entry);
    assert.equal(project(unresolved, clock).closure, null);
    const disposition = {
      obligation: entry.key,
      authority: "scope-owner",
      policyVersion: "1",
      expiresAtMs: 150,
    };
    assert.equal(
      project({ ...unresolved, dispositions: [disposition] }, clock).obligations[0]?.evidence,
      "abandoned",
    );
    assert.equal(
      project({ ...unresolved, dispositions: [disposition], policyVersion: "2" }, clock).closure,
      null,
    );
    assert.equal(project({ ...unresolved, dispositions: [disposition] }, 150).closure, null);
  }
  const duplicate = withProof(plan, { status: "duplicate", successor: ref("2") });
  const verified: Snapshot = {
    ...duplicate,
    observation: {
      ...duplicate.observation,
      samples: [
        ...duplicate.observation.samples,
        { ref: ref("2"), proof: { status: "completed" } },
      ],
    },
  };
  assert.ok(project(verified, clock).closure);
  assert.equal(
    project(
      {
        ...verified,
        observation: {
          ...verified.observation,
          samples: [...verified.observation.samples, ...verified.observation.samples],
        },
      },
      clock,
    ).obligations[0]?.evidence,
    "duplicate_sample",
  );
});

void test("sequencing ties stay local and material ambiguity routes a single stable question", () => {
  const plan = snapshot();
  const first = operation("a");
  const second = operation("b");
  const ready = {
    ...plan,
    operations: [second, first],
    grants: [grant(plan, first), grant(plan, second)],
  };
  assert.equal(project(ready, clock).handoff.next?.operation, "a");
  assert.deepEqual(project(ready, clock).handoff.questions, []);
  const question = operation("resolve", "1", {
    class: "material",
    policy: { mode: "reserved", authority: "product-owner" },
  });
  const original = project({ ...ready, operations: [second, first, question] }, clock).handoff;
  const reordered = project(
    { ...ready, operations: [{ ...question, id: "renamed", priority: 1 }, first, second] },
    clock,
  ).handoff;
  const [reserved] = original.questions;
  assert.ok(reserved);
  assert.equal(original.questions.length, 1);
  assert.equal(reserved.authority, "product-owner");
  assert.equal(reserved.key, reordered.questions[0]?.key);
  assert.equal(original.next?.operation, "a");
});

void test("reserved effects require the exact approval and respect denials and revocations", () => {
  const plan = snapshot();
  for (const id of ["destroy", "publish", "waiver", "spend"]) {
    const action = operation(id, "1", {
      class: "protected",
      policy: { mode: "reserved", authority: "owner" },
    });
    const pending = { ...plan, operations: [action] };
    const [question] = project(pending, clock).handoff.questions;
    assert.ok(question);
    assert.equal(project(pending, clock).handoff.next, null);
    const approval = {
      key: question.key,
      authority: "owner",
      expiresAtMs: 140,
      verdict: "approved" as const,
    };
    const approved = { ...pending, decisions: [approval] };
    assert.equal(project(approved, clock).handoff.next?.class, "reuse_decision");
    assert.equal(project(approved, 140).handoff.next, null);
    for (const verdict of ["denied", "revoked"] as const) {
      assert.equal(
        project({ ...approved, decisions: [{ ...approval, verdict }] }, clock).actions[0]?.reason,
        verdict,
      );
    }
    const changes: readonly Partial<Operation>[] = [
      { verifiableTarget: ["project", "1", "commit-b"] },
      { verifiableTarget: ["other", "1", "commit-a"], permissionBoundary: ["other", 10, 1] },
      { permissionBoundary: ["project", 10, 12] },
    ];
    for (const change of changes) {
      const result = project({ ...approved, operations: [{ ...action, ...change }] }, clock);
      assert.equal(result.handoff.next, null);
      assert.notEqual(result.handoff.questions[0]?.key, question.key);
    }
  }
});

void test("timeout uses an existing grant, alerts honor the threshold and pause has no expiry", () => {
  const base = snapshot();
  const safe = operation("safe", "1", { fallbackOnly: true });
  const wait = { sinceMs: 95, alertAfterMs: 10, fallbackAtMs: 105, fallback: safe.id } as const;
  const pending = operation("publish", "1", {
    class: "protected",
    policy: { mode: "reserved", authority: "owner" },
    wait,
  });
  const plan = { ...base, operations: [pending, safe], grants: [grant(base, safe)] };
  assert.equal(project(plan, 104).handoff.next, null);
  assert.equal(project(plan, 104).handoff.questions[0]?.alert, false);
  assert.equal(project(plan, 105).handoff.next?.operation, "safe");
  assert.equal(project(plan, 105).handoff.questions[0]?.alert, true);
  assert.equal(project({ ...plan, grants: [] }, 105).handoff.next, null);
  const off = {
    ...plan,
    operations: [{ ...pending, wait: { ...wait, alertAfterMs: "off" as const } }, safe],
  };
  assert.equal(project(off, 110).handoff.questions[0]?.alert, false);
  const paused = {
    ...plan,
    items: base.items.map((item) => ({ ...item, state: "paused" as const })),
  };
  assert.equal(project(paused, 110).handoff.next, null);
  assert.deepEqual(project(paused, 110).handoff.questions, []);
  assert.equal(project(paused, 1000).handoff.pending[0]?.reason, "paused");
});

void test("invalid dependency graphs and duplicate item ids preserve the hold", () => {
  const plan = withProof(snapshot(["1", "2"]), { status: "completed" });
  const cyclic = {
    ...plan,
    items: plan.items.map((item) => ({ ...item, after: [item.id === "1" ? "2" : "1"] })),
  };
  assert.equal(project(cyclic, clock).handoff.pending[0]?.reason, "invalid_dependency_graph");
  assert.equal(project(cyclic, clock).closure, null);
  const duplicate = { ...plan, items: [...plan.items, ...plan.items] };
  assert.equal(project(duplicate, clock).handoff.pending[0]?.reason, "invalid_plan");
  assert.equal(project(duplicate, clock).closure, null);
});
