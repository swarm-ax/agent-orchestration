import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import {
  assertNonEmptyText,
  assertNonNegativeInt,
  assertPositiveInt,
  assertSafeAdd,
  readCount,
  readText,
  type StateReader,
  type StateStore,
} from "./store.ts";

const classRank = { "accepted-risk": 0, "follow-up": 1, blocking: 2 } as const;
const roleRank = { orchestrator: 0, "tie-breaker": 1, owner: 2 } as const;
const actorRoles = Object.keys(roleRank) as AdjudicationActorRole[];
const adjudicatedClasses = Object.keys(classRank) as AdjudicatedClass[];
const auditStatuses = ["none", "queued", "upheld", "overturned"] as const;
const hardClasses = new Set(["security", "data-loss", "regression-vs-base", "false-pass", "hang"]);

export type AdjudicatedClass = keyof typeof classRank;
export type AdjudicationActorRole = keyof typeof roleRank;
export type AdjudicationAuditStatus = (typeof auditStatuses)[number];

export type AdjudicationKey = {
  readonly repo: string;
  readonly refKey: string;
  readonly roundRunId: string;
  readonly findingId: string;
};

type Decision = {
  readonly originalClass: string;
  readonly adjudicatedClass: AdjudicatedClass;
  readonly reasonCode: string;
  readonly evidenceRef?: string | null;
  readonly evidenceSha?: string | null;
  readonly note: string;
  readonly actorRole: AdjudicationActorRole;
  readonly actorRunId: string;
  readonly actorModel?: string | null;
};

export type UpsertAdjudicationInput = AdjudicationKey &
  Decision & {
    readonly fencingToken: number;
    readonly expectedVersion?: number;
    readonly implementerRuns: ReadonlySet<string>;
    readonly nowMs: number;
  };

export type ReviewAdjudication = AdjudicationKey &
  Decision & {
    readonly evidenceRef: string | null;
    readonly evidenceSha: string | null;
    readonly actorModel: string | null;
    readonly fencingToken: number;
    readonly version: number;
    readonly conflictFlag: boolean;
    readonly auditStatus: AdjudicationAuditStatus;
    readonly createdAtMs: number;
    readonly updatedAtMs: number;
  };

export class StaleFencingTokenError extends Error {
  readonly code = "STALE_FENCING_TOKEN";
  constructor(supplied: number, current: number) {
    super(`Stale adjudication fencing token ${supplied}; current token is ${current}`);
    this.name = "StaleFencingTokenError";
  }
}

export class AdjudicationVersionMismatchError extends Error {
  readonly code = "ADJUDICATION_VERSION_MISMATCH";
  constructor(expected: number, current: number) {
    super(`Adjudication version mismatch: expected ${expected}, found ${current}`);
    this.name = "AdjudicationVersionMismatchError";
  }
}

export class AdjudicationAuthorityError extends Error {
  readonly code = "ADJUDICATION_AUTHORITY";
  constructor(actorRole: AdjudicationActorRole, currentRole: AdjudicationActorRole) {
    super(`Adjudication by ${actorRole} cannot overwrite a decision by ${currentRole}`);
    this.name = "AdjudicationAuthorityError";
  }
}

export class AdjudicationAuditTransitionError extends Error {
  readonly code = "INVALID_ADJUDICATION_AUDIT_TRANSITION";
  constructor(from: AdjudicationAuditStatus, to: AdjudicationAuditStatus) {
    super(`Invalid adjudication audit transition from ${from} to ${to}`);
    this.name = "AdjudicationAuditTransitionError";
  }
}

const auditTransitions = {
  none: ["none", "queued"],
  queued: ["queued", "upheld", "overturned"],
  upheld: ["upheld"],
  overturned: ["overturned"],
} as const satisfies Record<AdjudicationAuditStatus, readonly AdjudicationAuditStatus[]>;

function enumValue<T extends string>(value: unknown, values: readonly T[], name: string): T {
  const match = values.find((candidate) => candidate === value);
  if (match === undefined) throw new RangeError(`Invalid ${name}`);
  return match;
}

function keyParams(key: AdjudicationKey): [string, string, string, string] {
  return [
    assertNonEmptyText(key.repo, "repo"),
    assertNonEmptyText(key.refKey, "refKey"),
    assertNonEmptyText(key.roundRunId, "roundRunId"),
    assertNonEmptyText(key.findingId, "findingId"),
  ];
}

function nullableText(value: SQLOutputValue | undefined, name: string): string | null {
  return value === null ? null : readText(value, name);
}

function toAdjudication(row: Record<string, SQLOutputValue>): ReviewAdjudication {
  return {
    repo: readText(row.repo, "repo"),
    refKey: readText(row.ref_key, "ref_key"),
    roundRunId: readText(row.round_run_id, "round_run_id"),
    findingId: readText(row.finding_id, "finding_id"),
    originalClass: readText(row.original_class, "original_class"),
    adjudicatedClass: enumValue(row.adjudicated_class, adjudicatedClasses, "adjudicatedClass"),
    reasonCode: readText(row.reason_code, "reason_code"),
    evidenceRef: nullableText(row.evidence_ref, "evidence_ref"),
    evidenceSha: nullableText(row.evidence_sha, "evidence_sha"),
    note: readText(row.note, "note"),
    actorRole: enumValue(row.actor_role, actorRoles, "actorRole"),
    actorRunId: readText(row.actor_run_id, "actor_run_id"),
    actorModel: nullableText(row.actor_model, "actor_model"),
    fencingToken: readCount(row.fencing_token, "fencing_token"),
    version: readCount(row.version, "version"),
    conflictFlag: row.conflict_flag === 1,
    auditStatus: enumValue(row.audit_status, auditStatuses, "auditStatus"),
    createdAtMs: readCount(row.created_at_ms, "created_at_ms"),
    updatedAtMs: readCount(row.updated_at_ms, "updated_at_ms"),
  };
}

function validateDecision(input: UpsertAdjudicationInput): void {
  for (const name of ["originalClass", "reasonCode", "note", "actorRunId"] as const) {
    assertNonEmptyText(input[name], name);
  }
  for (const name of ["evidenceRef", "evidenceSha", "actorModel"] as const) {
    const value = input[name];
    if (value !== null && value !== undefined) assertNonEmptyText(value, name);
  }
  enumValue(input.adjudicatedClass, adjudicatedClasses, "adjudicatedClass");
  enumValue(input.actorRole, actorRoles, "actorRole");
  assertNonNegativeInt(input.fencingToken, "fencingToken");
  assertNonNegativeInt(input.nowMs, "nowMs");
  if (input.implementerRuns.has(input.actorRunId))
    throw new Error("An implementer run cannot adjudicate its own review");
  if (
    hardClasses.has(input.originalClass) &&
    input.adjudicatedClass !== "blocking" &&
    input.note.trim().length < 12
  )
    throw new RangeError("Hard-class downgrades require a note of at least 12 characters");
}

const keyWhere = "repo = ? AND ref_key = ? AND round_run_id = ? AND finding_id = ?";

function getInTx(
  db: DatabaseSync,
  key: ReturnType<typeof keyParams>,
): ReviewAdjudication | undefined {
  const row = db.prepare(`SELECT * FROM review_adjudications WHERE ${keyWhere}`).get(...key);
  return row === undefined ? undefined : toAdjudication(row);
}

function assertVersion(expected: number | undefined, current: number): void {
  if (expected === undefined) return;
  assertNonNegativeInt(expected, "expectedVersion");
  if (expected !== current) throw new AdjudicationVersionMismatchError(expected, current);
}

function normalizedDecisionValue(value: string | null | undefined): string | null {
  return value ?? null;
}

function sameDecision(input: Decision, existing: ReviewAdjudication): boolean {
  return (
    normalizedDecisionValue(input.originalClass) === existing.originalClass &&
    normalizedDecisionValue(input.adjudicatedClass) === existing.adjudicatedClass &&
    normalizedDecisionValue(input.reasonCode) === existing.reasonCode &&
    normalizedDecisionValue(input.evidenceRef) === existing.evidenceRef &&
    normalizedDecisionValue(input.evidenceSha) === existing.evidenceSha &&
    normalizedDecisionValue(input.note) === existing.note &&
    normalizedDecisionValue(input.actorRole) === existing.actorRole &&
    normalizedDecisionValue(input.actorRunId) === existing.actorRunId &&
    normalizedDecisionValue(input.actorModel) === existing.actorModel
  );
}

function resolveDecision(input: UpsertAdjudicationInput, existing?: ReviewAdjudication) {
  const fencingToken = input.fencingToken;
  if (existing === undefined) {
    assertVersion(input.expectedVersion, 0);
    return { decision: input, conflictFlag: false, fencingToken, auditStatus: "none" };
  }
  if (input.originalClass !== existing.originalClass)
    throw new Error("Cannot change the original class of an adjudicated finding");
  const precedence = roleRank[input.actorRole] - roleRank[existing.actorRole];
  if (precedence < 0) throw new AdjudicationAuthorityError(input.actorRole, existing.actorRole);
  if (precedence === 0 && fencingToken > 0 && fencingToken < existing.fencingToken)
    throw new StaleFencingTokenError(fencingToken, existing.fencingToken);
  assertVersion(input.expectedVersion, existing.version);
  const { auditStatus } = existing;
  if (precedence > 0)
    return {
      decision: input,
      conflictFlag: false,
      fencingToken,
      auditStatus: input.adjudicatedClass === existing.adjudicatedClass ? auditStatus : "none",
    };
  if (sameDecision(input, existing)) return existing;
  const token = Math.max(fencingToken, existing.fencingToken);
  if (input.actorRole !== "orchestrator")
    return { decision: input, conflictFlag: false, fencingToken: token, auditStatus };
  if (auditStatus !== "none")
    throw new Error(`Cannot overwrite adjudication with audit status ${auditStatus}`);

  const conflicting =
    (input.fencingToken === 0 || input.fencingToken === existing.fencingToken) &&
    input.actorRunId !== existing.actorRunId &&
    input.adjudicatedClass !== existing.adjudicatedClass;
  // Keep the stricter decision and its provenance until an authoritative resolution.
  const conflictFlag = conflicting || existing.conflictFlag;
  const decision =
    conflictFlag && classRank[existing.adjudicatedClass] > classRank[input.adjudicatedClass]
      ? existing
      : input;
  return { decision, conflictFlag, fencingToken: token, auditStatus };
}

export function upsertAdjudication(
  store: StateStore,
  input: UpsertAdjudicationInput,
): ReviewAdjudication {
  const key = keyParams(input);
  validateDecision(input);
  return store.tx((db) => {
    const existing = getInTx(db, key);
    const resolved = resolveDecision(input, existing);
    if (!("decision" in resolved)) return resolved;
    const { decision, conflictFlag, fencingToken, auditStatus } = resolved;
    const row = db
      .prepare(`
      INSERT INTO review_adjudications(
        repo, ref_key, round_run_id, finding_id, original_class, adjudicated_class, reason_code,
        evidence_ref, evidence_sha, note, actor_role, actor_run_id, actor_model, fencing_token,
        version, conflict_flag, audit_status, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(repo, ref_key, round_run_id, finding_id) DO UPDATE SET
        adjudicated_class = excluded.adjudicated_class, reason_code = excluded.reason_code,
        evidence_ref = excluded.evidence_ref, evidence_sha = excluded.evidence_sha, note = excluded.note,
        actor_role = excluded.actor_role, actor_run_id = excluded.actor_run_id,
        actor_model = excluded.actor_model, fencing_token = excluded.fencing_token,
        version = excluded.version, conflict_flag = excluded.conflict_flag,
        audit_status = excluded.audit_status, updated_at_ms = excluded.updated_at_ms
      RETURNING *
    `)
      .get(
        ...key,
        decision.originalClass,
        decision.adjudicatedClass,
        decision.reasonCode,
        decision.evidenceRef ?? null,
        decision.evidenceSha ?? null,
        decision.note,
        decision.actorRole,
        decision.actorRunId,
        decision.actorModel ?? null,
        fencingToken,
        assertSafeAdd(existing?.version ?? 0, 1, "adjudication version"),
        Number(conflictFlag),
        auditStatus,
        existing?.createdAtMs ?? input.nowMs,
        Math.max(existing?.updatedAtMs ?? 0, input.nowMs),
      );
    if (row === undefined) throw new Error("Adjudication write returned no row");
    return toAdjudication(row);
  });
}

export function getAdjudication(
  store: StateReader,
  key: AdjudicationKey,
): ReviewAdjudication | undefined {
  const params = keyParams(key);
  return store.read((db) => getInTx(db, params));
}

export function listAdjudicationsForRef(
  store: StateReader,
  repo: string,
  refKey: string,
): ReviewAdjudication[] {
  assertNonEmptyText(repo, "repo");
  assertNonEmptyText(refKey, "refKey");
  const sql = `SELECT * FROM review_adjudications WHERE repo = ? AND ref_key = ?
    ORDER BY updated_at_ms, round_run_id, finding_id`;
  return store.read((db) => db.prepare(sql).all(repo, refKey).map(toAdjudication));
}

export function listAuditQueue(store: StateReader, limit = 100): ReviewAdjudication[] {
  assertPositiveInt(limit, "limit");
  const sql = `SELECT * FROM review_adjudications WHERE audit_status = 'queued'
    ORDER BY updated_at_ms, repo, ref_key, round_run_id, finding_id LIMIT ?`;
  return store.read((db) => db.prepare(sql).all(limit).map(toAdjudication));
}

export function updateAuditStatus(
  store: StateStore,
  key: AdjudicationKey,
  auditStatus: AdjudicationAuditStatus,
  expectedVersion: number,
  nowMs: number,
): ReviewAdjudication {
  const params = keyParams(key);
  enumValue(auditStatus, auditStatuses, "auditStatus");
  assertNonNegativeInt(nowMs, "nowMs");
  return store.tx((db) => {
    const existing = getInTx(db, params);
    assertVersion(expectedVersion, existing?.version ?? 0);
    if (existing === undefined) throw new Error("Adjudication not found");
    const allowed: readonly AdjudicationAuditStatus[] = auditTransitions[existing.auditStatus];
    if (!allowed.includes(auditStatus))
      throw new AdjudicationAuditTransitionError(existing.auditStatus, auditStatus);
    if (existing.auditStatus === auditStatus) return existing;
    const row = db
      .prepare(`
      UPDATE review_adjudications SET audit_status = ?, updated_at_ms = ?, version = ?
      WHERE ${keyWhere} RETURNING *
    `)
      .get(
        auditStatus,
        Math.max(existing.updatedAtMs, nowMs),
        assertSafeAdd(existing.version, 1, "adjudication version"),
        ...params,
      );
    if (row === undefined) throw new Error("Audit update returned no row");
    return toAdjudication(row);
  });
}
