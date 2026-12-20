import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  AdjudicationAuthorityError,
  AdjudicationVersionMismatchError,
  getAdjudication,
  listAuditQueue,
  openStateStore,
  StaleFencingTokenError,
  updateAuditStatus,
  upsertAdjudication,
  type UpsertAdjudicationInput,
} from "./entry.ts";

const input = {
  repo: "example/project",
  refKey: "pr:1",
  roundRunId: "round",
  findingId: "finding",
  originalClass: "data-loss",
  adjudicatedClass: "accepted-risk",
  reasonCode: "unreachable_guard",
  note: "Guard cannot be reached.",
  actorRole: "orchestrator",
  actorRunId: "coordinator",
  implementerRuns: new Set<string>(),
  fencingToken: 10,
  nowMs: 100,
} satisfies UpsertAdjudicationInput;

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "adjudication-authority-"));
  const store = openStateStore(join(directory, "state.db"));
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return store;
}

void test("owner supersedes tie-breaker regardless of the prior role's fence, with CAS", (t) => {
  const store = setup(t);
  const tieBreaker = { ...input, actorRole: "tie-breaker", actorRunId: "tie" } as const;
  const original = upsertAdjudication(store, tieBreaker);
  const owner = { ...input, actorRole: "owner", actorRunId: "owner", fencingToken: 2 } as const;

  assert.throws(
    () => upsertAdjudication(store, { ...owner, expectedVersion: original.version + 1 }),
    AdjudicationVersionMismatchError,
  );
  const resolved = upsertAdjudication(store, { ...owner, expectedVersion: original.version });
  assert.equal(resolved.actorRole, "owner");
  assert.equal(resolved.fencingToken, 2);
  assert.equal(resolved.version, original.version + 1);

  assert.throws(
    () => upsertAdjudication(store, { ...tieBreaker, fencingToken: 100 }),
    AdjudicationAuthorityError,
  );
  assert.throws(
    () => upsertAdjudication(store, { ...owner, fencingToken: 1 }),
    StaleFencingTokenError,
  );
  assert.deepEqual(getAdjudication(store, input), resolved);
  const later = upsertAdjudication(store, {
    ...owner,
    fencingToken: 3,
    adjudicatedClass: "blocking",
  });
  assert.equal(later.fencingToken, 3);
  assert.equal(later.adjudicatedClass, "blocking");
});

void test("queued audit and version survive identical retries and divergent writes are rejected", (t) => {
  const store = setup(t);
  const original = upsertAdjudication(store, input);
  const queued = updateAuditStatus(store, input, "queued", original.version, 101);
  assert.deepEqual(
    upsertAdjudication(store, {
      ...input,
      nowMs: 120,
      evidenceRef: null,
      expectedVersion: queued.version,
    }),
    queued,
  );
  assert.throws(() => upsertAdjudication(store, { ...input, adjudicatedClass: "blocking" }), {
    message: "Cannot overwrite adjudication with audit status queued",
  });
  assert.deepEqual(listAuditQueue(store), [queued]);
});

void test("terminal audits survive retries and are cleared only by an authoritative new disposition", (t) => {
  const store = setup(t);
  for (const [auditStatus, actorRole] of [
    ["overturned", "owner"],
    ["upheld", "tie-breaker"],
  ] as const) {
    const decision = { ...input, findingId: auditStatus };
    const original = upsertAdjudication(store, decision);
    const queued = updateAuditStatus(store, decision, "queued", original.version, 101);
    const audited = updateAuditStatus(store, decision, auditStatus, queued.version, 102);

    assert.deepEqual(upsertAdjudication(store, { ...decision, nowMs: 120 }), audited);
    assert.throws(
      () =>
        upsertAdjudication(store, {
          ...decision,
          fencingToken: 11,
          reasonCode: "duplicate_of_fixed",
        }),
      { message: `Cannot overwrite adjudication with audit status ${auditStatus}` },
    );
    assert.deepEqual(getAdjudication(store, decision), audited);
    const resolved = upsertAdjudication(store, {
      ...decision,
      actorRole,
      actorRunId: actorRole,
      adjudicatedClass: "blocking",
      fencingToken: 0,
      expectedVersion: audited.version,
      nowMs: 121,
    });
    assert.equal(resolved.actorRole, actorRole);
    assert.equal(resolved.auditStatus, "none");
    assert.equal(resolved.version, audited.version + 1);
    assert.equal(resolved.conflictFlag, false);
  }
});
