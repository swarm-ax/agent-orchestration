import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { Worker } from "node:worker_threads";

import {
  AdjudicationAuditTransitionError,
  AdjudicationAuthorityError,
  AdjudicationVersionMismatchError,
  computeOverSeverityEb,
  getAdjudication,
  getOrchestratorAbuseRollup,
  getReviewerCalibration,
  listAdjudicationsForRef,
  listAuditQueue,
  listReviewerCalibrations,
  openStateReader,
  openStateStore,
  recordOrchestratorAuditOutcome,
  recordOrchestratorOpportunity,
  recordReviewerPrSummary,
  SchemaVersionError,
  STATE_STORE_SCHEMA_DDL,
  StaleFencingTokenError,
  updateAuditStatus,
  upsertAdjudication,
  type AdjudicationAuditStatus,
  type UpsertAdjudicationInput,
} from "./entry.ts";

const input = {
  repo: "example/project",
  refKey: "pr:1",
  roundRunId: "round",
  findingId: "finding",
  originalClass: "regression-vs-base",
  adjudicatedClass: "accepted-risk",
  reasonCode: "unreachable_guard",
  note: "Guard cannot be reached.",
  actorRole: "orchestrator",
  actorRunId: "coordinator-1",
  implementerRuns: new Set(["implementer"]),
  fencingToken: 0,
  nowMs: 100,
} satisfies UpsertAdjudicationInput;

function tempPath(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "review-adjudications-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "state.db");
}

function setup(t: TestContext) {
  const path = tempPath(t);
  const store = openStateStore(path);
  t.after(() => store.close());
  return { store, path };
}

void test("v1 upgrades additively while readers accept only v2", (t) => {
  const path = tempPath(t);
  using legacy = new DatabaseSync(path);
  const v1End = STATE_STORE_SCHEMA_DDL.indexOf("CREATE TABLE IF NOT EXISTS review_adjudications");
  assert.ok(v1End > 0);
  legacy.exec(`
    PRAGMA journal_mode=WAL;
    ${STATE_STORE_SCHEMA_DDL.slice(0, v1End)}
    INSERT INTO meta VALUES (1, 1, 42, 42);
    INSERT INTO selection_rollup VALUES ('existing', 4, 3, 1, 50, 42);
  `);
  assert.throws(() => openStateReader(path), { found: 1 });
  assert.equal(legacy.prepare("SELECT schema_version FROM meta").get()?.schema_version, 1);

  // A failed v2 DDL rolls back the tables already created.
  legacy.exec("CREATE INDEX reviewer_calibration_rollup ON selection_rollup(total_count)");
  assert.throws(() => openStateStore(path));
  assert.equal(legacy.prepare("SELECT schema_version FROM meta").get()?.schema_version, 1);
  assert.equal(
    legacy.prepare("SELECT name FROM sqlite_master WHERE name = 'review_adjudications'").get(),
    undefined,
  );
  legacy.exec("DROP INDEX reviewer_calibration_rollup");
  const store = openStateStore(path, { nowMs: 100 });
  t.after(() => store.close());
  const meta = store.db.prepare("SELECT * FROM meta").get();
  assert.equal(meta?.schema_version, 2);
  assert.equal(meta.created_at_ms, 42);
  assert.equal(meta.updated_at_ms, 100);
  assert.equal(store.db.prepare("SELECT total_count FROM selection_rollup").get()?.total_count, 4);
  assert.equal(upsertAdjudication(store, input).version, 1);
  const reader = openStateReader(path);
  reader.close();

  for (const version of [0, 3, 1.5, "corrupt", 9007199254740993n]) {
    legacy.prepare("UPDATE meta SET schema_version = ?").run(version);
    assert.throws(() => openStateStore(path), SchemaVersionError);
    assert.throws(() => openStateReader(path), SchemaVersionError);
  }
  legacy.exec("ALTER TABLE meta RENAME COLUMN schema_version TO bad_column");
  assert.throws(() => openStateStore(path), SchemaVersionError);
  assert.throws(() => openStateReader(path), SchemaVersionError);
});

void test("fencing and CAS reject stale writes and protect authoritative decisions", (t) => {
  const { store } = setup(t);
  assert.equal(
    upsertAdjudication(store, { ...input, fencingToken: 10, expectedVersion: 0 }).version,
    1,
  );
  assert.throws(
    () => upsertAdjudication(store, { ...input, fencingToken: 9 }),
    StaleFencingTokenError,
  );
  assert.throws(
    () => upsertAdjudication(store, { ...input, fencingToken: 10, expectedVersion: 0 }),
    AdjudicationVersionMismatchError,
  );
  assert.equal(getAdjudication(store, input)?.version, 1);

  for (const role of ["owner", "tie-breaker"] as const) {
    const key = { ...input, findingId: role };
    upsertAdjudication(store, { ...key, fencingToken: 10 });
    const conflict = upsertAdjudication(store, {
      ...key,
      fencingToken: 10,
      adjudicatedClass: "blocking",
      actorRunId: "coordinator-2",
    });
    assert.equal(conflict.conflictFlag, true);
    const resolved = upsertAdjudication(store, {
      ...key,
      actorRole: role,
      fencingToken: 1,
      expectedVersion: conflict.version,
    });
    assert.equal(resolved.version, 3);
    assert.equal(resolved.conflictFlag, false);
    assert.equal(resolved.actorRole, role);
    assert.equal(resolved.fencingToken, 1);
    assert.throws(
      () => upsertAdjudication(store, { ...key, fencingToken: 11 }),
      AdjudicationAuthorityError,
    );
  }

  assert.throws(() => upsertAdjudication(store, { ...input, actorRunId: "implementer" }), {
    message: "An implementer run cannot adjudicate its own review",
  });
  assert.throws(() => upsertAdjudication(store, { ...input, note: " short " }), {
    message: "Hard-class downgrades require a note of at least 12 characters",
  });
});

void test("competing coordinators keep the strictest class and its provenance in either order", (t) => {
  const { store, path } = setup(t);
  const other = openStateStore(path);
  t.after(() => other.close());
  const pairs = [
    ["accepted-risk", "follow-up", "follow-up"],
    ["follow-up", "blocking", "blocking"],
    ["blocking", "accepted-risk", "blocking"],
  ] as const;
  for (const [left, right, strictest] of pairs) {
    for (const [first, second] of [
      [left, right],
      [right, left],
    ] as const) {
      const key = { ...input, findingId: `${first}:${second}` };
      upsertAdjudication(store, { ...key, adjudicatedClass: first });
      const result = upsertAdjudication(other, {
        ...key,
        adjudicatedClass: second,
        actorRunId: "coordinator-2",
      });
      assert.equal(result.adjudicatedClass, strictest);
      assert.equal(result.actorRunId, strictest === first ? "coordinator-1" : "coordinator-2");
      assert.equal(result.conflictFlag, true);
      assert.equal(result.version, 2);
      assert.deepEqual(getAdjudication(store, key), result);
    }
  }

  upsertAdjudication(store, { ...input, fencingToken: 10, adjudicatedClass: "blocking" });
  const newer = upsertAdjudication(other, {
    ...input,
    actorRunId: "coordinator-2",
    fencingToken: 11,
  });
  assert.equal(newer.adjudicatedClass, "accepted-risk");
  assert.equal(newer.conflictFlag, false);
});

void test("simultaneous WAL writers increment both versions and record a conflict", async (t) => {
  const { store, path } = setup(t);
  const barrier = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const entry = new URL("./entry.ts", import.meta.url).href;
  const actions = (["follow-up", "blocking"] as const).map((adjudicatedClass) => {
    const worker = new Worker(
      `
      const { parentPort, workerData } = require("node:worker_threads");
      import(workerData.entry).then(({ openStateStore, upsertAdjudication }) => {
        const store = openStateStore(workerData.path);
        try {
          parentPort.postMessage("ready");
          Atomics.wait(workerData.barrier, 0, 0);
          upsertAdjudication(store, workerData.input);
        } finally {
          store.close();
        }
      });
    `,
      {
        eval: true,
        workerData: {
          path,
          barrier,
          entry,
          input: { ...input, adjudicatedClass, actorRunId: adjudicatedClass },
        },
      },
    );
    t.after(() => worker.terminate().then(() => undefined));
    return {
      ready: new Promise<void>((resolve, reject) => {
        worker.once("message", () => resolve()).once("error", reject);
      }),
      finished: new Promise<number>((resolve) => {
        worker.once("exit", resolve);
      }),
    };
  });
  await Promise.all(actions.map(({ ready }) => ready));
  Atomics.store(barrier, 0, 1);
  Atomics.notify(barrier, 0);
  assert.deepEqual(await Promise.all(actions.map(({ finished }) => finished)), [0, 0]);
  const result = getAdjudication(store, input);
  assert.equal(result?.adjudicatedClass, "blocking");
  assert.equal(result.version, 2);
  assert.equal(result.conflictFlag, true);
});

void test("audit transitions and queues are versioned and visible to a read-only WAL connection", (t) => {
  const { store, path } = setup(t);
  const reader = openStateReader(path);
  t.after(() => reader.close());
  const states = ["none", "queued", "upheld", "overturned"] as const;
  const matrix = {
    none: [true, true, false, false],
    queued: [false, true, true, true],
    upheld: [false, false, true, false],
    overturned: [false, false, false, true],
  } satisfies Record<AdjudicationAuditStatus, readonly [boolean, boolean, boolean, boolean]>;
  for (const from of states) {
    for (const [index, to] of states.entries()) {
      const key = { ...input, findingId: `${from}:${to}` };
      let current = upsertAdjudication(store, key);
      if (from !== "none") current = updateAuditStatus(store, key, "queued", current.version, 101);
      if (from === "upheld" || from === "overturned")
        current = updateAuditStatus(store, key, from, current.version, 102);
      const apply = () => updateAuditStatus(store, key, to, current.version, 103);
      if (matrix[from][index] === true) {
        const next = apply();
        assert.equal(next.auditStatus, to);
        assert.equal(next.version, current.version + Number(from !== to));
        assert.deepEqual(getAdjudication(reader, key), next);
      } else {
        assert.throws(apply, AdjudicationAuditTransitionError);
        assert.deepEqual(getAdjudication(reader, key), current);
      }
    }
  }
  const original = upsertAdjudication(store, input);
  reader.read((db) => {
    const query = db.prepare("SELECT audit_status FROM review_adjudications WHERE finding_id = ?");
    assert.equal(query.get(input.findingId)?.audit_status, "none");
    updateAuditStatus(store, input, "queued", original.version, 104);
    assert.equal(query.get(input.findingId)?.audit_status, "none");
  });
  assert.equal(getAdjudication(reader, input)?.auditStatus, "queued");
  assert.throws(
    () => updateAuditStatus(store, input, "overturned", original.version, 105),
    AdjudicationVersionMismatchError,
  );
  assert.ok(listAuditQueue(reader).some((row) => row.findingId === input.findingId));
  assert.equal(listAdjudicationsForRef(reader, input.repo, input.refKey).length, 17);
  assert.throws(() => reader.db.exec("DELETE FROM review_adjudications"), {
    message: "attempt to write a readonly database",
  });
});

void test("reviewer totals accumulate, decay and replace an overturned PR contribution", (t) => {
  const { store } = setup(t);
  const summary = {
    modelId: "reviewer",
    stratumKey: "high:delta",
    snapshotEpoch: "epoch",
    nowMs: 0,
  };
  recordReviewerPrSummary(store, { ...summary, weight: 1, zBar: 0.375, otherBlockNum: 1 });
  const corrected = recordReviewerPrSummary(store, {
    ...summary,
    weight: 1,
    zBar: 0,
    confirmedHardNum: 1,
    previous: { weight: 1, zBar: 0.375, otherBlockNum: 1 },
  });
  assert.equal(corrected.effPrWeight, 1);
  assert.equal(corrected.overseverityNum, 0);
  assert.equal(corrected.otherBlockNum, 0);
  const latest = recordReviewerPrSummary(store, {
    ...summary,
    weight: 1,
    zBar: 1,
    nowMs: 30 * 86400 * 1000,
    eProcessFactor: 2,
  });
  assert.equal(latest.effPrWeight, 1.5);
  assert.equal(latest.overseverityNum, 1);
  assert.equal(latest.confirmedHardNum, 0.5);
  assert.equal(latest.eProcessValue, 2);
  assert.deepEqual(listReviewerCalibrations(store, summary.modelId), [latest]);

  for (const weight of [NaN, Infinity, -1]) {
    assert.throws(
      () => recordReviewerPrSummary(store, { ...summary, weight, zBar: 0 }),
      RangeError,
    );
    assert.throws(() => computeOverSeverityEb({ prSummaries: [{ weight, zBar: 0 }] }), RangeError);
  }
  assert.ok(Math.abs(computeOverSeverityEb({ prSummaries: [] }).osiHat - 0.15) < 1e-9);
  assert.throws(
    () =>
      recordReviewerPrSummary(store, {
        ...summary,
        weight: 0,
        zBar: 0,
        eProcessFactor: Number.MAX_VALUE,
      }),
    RangeError,
  );
  assert.deepEqual(getReviewerCalibration(store, summary.modelId, summary.stratumKey), latest);
});

void test("orchestrator rollups count opportunities and audit misses and reject invalid e-process products", (t) => {
  const { store } = setup(t);
  const event = { actorModel: "coordinator", findingTier: "hard", nowMs: 1 } as const;
  recordOrchestratorOpportunity(store, { ...event, downgraded: true, weight: 0.5 });
  recordOrchestratorOpportunity(store, { ...event, downgraded: false });
  recordOrchestratorAuditOutcome(store, { ...event, outcome: "upheld", eProcessFactor: 0.5 });
  const rollup = recordOrchestratorAuditOutcome(store, {
    ...event,
    outcome: "overturned",
    eProcessFactor: 4,
  });
  assert.deepEqual(rollup, {
    actorModel: "coordinator",
    findingTier: "hard",
    totalOpportunities: 1.5,
    downgradedCount: 0.5,
    auditedCount: 2,
    confirmedMisses: 1,
    eProcessAbuse: 2,
    lastEventMs: 1,
  });
  assert.equal(getOrchestratorAbuseRollup(store, event.actorModel, "soft"), undefined);
  assert.throws(
    () => recordOrchestratorOpportunity(store, { ...event, downgraded: true, weight: -1 }),
    RangeError,
  );
  assert.throws(
    () =>
      recordOrchestratorAuditOutcome(store, {
        ...event,
        outcome: "overturned",
        eProcessFactor: Infinity,
      }),
    RangeError,
  );
  const tiny = recordOrchestratorAuditOutcome(store, {
    ...event,
    outcome: "upheld",
    eProcessFactor: Number.MIN_VALUE,
  });
  assert.throws(
    () =>
      recordOrchestratorAuditOutcome(store, {
        ...event,
        outcome: "overturned",
        eProcessFactor: 0.1,
      }),
    RangeError,
  );
  assert.deepEqual(getOrchestratorAbuseRollup(store, event.actorModel, "hard"), tiny);
});
