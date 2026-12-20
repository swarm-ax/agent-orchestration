import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import {
  assertNonEmptyText,
  assertNonNegativeInt,
  assertSafeAdd,
  readCount,
  readText,
  type StateReader,
  type StateStore,
} from "./store.ts";

export const DISPOSITION_WEIGHTS = {
  confirmed: { z: 0, w: 1 },
  "ci-fail": { z: 0, w: 1 },
  overturned: { z: 0, w: 1 },
  contrived_soft: { z: 0.7, w: 0.8 },
  delta_other: { z: 0.7, w: 0.8 },
  orch_accepted_risk: { z: 1, w: 0.6 },
  confirmed_accepted_risk: { z: 1, w: 1 },
  native_non_blocking: { z: 0, w: 0 },
} as const;

export type ReviewerPrSummary = {
  readonly zBar: number;
  readonly weight: number;
};

type ReviewerContribution = ReviewerPrSummary & {
  readonly confirmedHardNum?: number;
  readonly otherBlockNum?: number;
};

export type ReviewerCalibrationInput = ReviewerContribution & {
  readonly modelId: string;
  readonly stratumKey: string;
  readonly snapshotEpoch: string;
  readonly nowMs: number;
  readonly eProcessFactor?: number;
  // For audit corrections, pass the old contribution rebased to nowMs with the new one.
  readonly previous?: ReviewerContribution;
};

export type ReviewerCalibration = {
  readonly modelId: string;
  readonly stratumKey: string;
  readonly snapshotEpoch: string;
  readonly effPrWeight: number;
  readonly overseverityNum: number;
  readonly confirmedHardNum: number;
  readonly otherBlockNum: number;
  readonly eProcessValue: number;
  readonly lastEventMs: number;
};

export type FindingTier = "hard" | "soft";

type OrchestratorRollupKey = { readonly actorModel: string; readonly findingTier: FindingTier };
type OrchestratorEvent = OrchestratorRollupKey & {
  readonly nowMs: number;
  readonly eProcessFactor?: number;
};

export type OrchestratorOpportunityInput = OrchestratorEvent & {
  readonly downgraded: boolean;
  readonly weight?: number;
};

export type OrchestratorAuditOutcomeInput = OrchestratorEvent & {
  readonly outcome: "upheld" | "overturned";
};

export type OrchestratorAbuseRollup = OrchestratorRollupKey & {
  readonly totalOpportunities: number;
  readonly downgradedCount: number;
  readonly auditedCount: number;
  readonly confirmedMisses: number;
  readonly eProcessAbuse: number;
  readonly lastEventMs: number;
};

const HALF_LIFE_MS = 30 * 86400 * 1000;

function nonNegative(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new RangeError(`${name} must be finite and non-negative`);
  return value;
}

function unitInterval(value: number, name: string): number {
  if (nonNegative(value, name) > 1) throw new RangeError(`${name} must be at most 1`);
  return value;
}

function positive(value: unknown, name: string): number {
  const checked = nonNegative(value, name);
  if (checked === 0) throw new RangeError(`${name} must be positive`);
  return checked;
}

export function computeOverSeverityEb(params: {
  readonly prSummaries: readonly ReviewerPrSummary[];
  readonly mu0?: number;
  readonly kappa0?: number;
}): { nEff: number; osiHat: number } {
  const mu0 = unitInterval(params.mu0 ?? 0.15, "mu0");
  const kappa0 = positive(params.kappa0 ?? 8, "kappa0");
  let nEff = 0;
  let numerator = 0;
  for (const { weight, zBar } of params.prSummaries) {
    nEff = nonNegative(nEff + nonNegative(weight, "weight"), "nEff");
    numerator += weight * unitInterval(zBar, "zBar");
  }
  const denominator = nonNegative(kappa0 + nEff, "posterior weight");
  return { nEff, osiHat: (kappa0 * mu0 + numerator) / denominator };
}

function reviewerRow(row: Record<string, SQLOutputValue>): ReviewerCalibration {
  return {
    modelId: readText(row.model_id, "model_id"),
    stratumKey: readText(row.stratum_key, "stratum_key"),
    snapshotEpoch: readText(row.snapshot_epoch, "snapshot_epoch"),
    effPrWeight: nonNegative(row.eff_pr_weight, "eff_pr_weight"),
    overseverityNum: nonNegative(row.overseverity_num, "overseverity_num"),
    confirmedHardNum: nonNegative(row.confirmed_hard_num, "confirmed_hard_num"),
    otherBlockNum: nonNegative(row.other_block_num, "other_block_num"),
    eProcessValue: positive(row.e_process_value, "e_process_value"),
    lastEventMs: readCount(row.last_event_ms, "last_event_ms"),
  };
}

function getReviewerInTx(db: DatabaseSync, modelId: string, stratumKey: string) {
  const row = db
    .prepare("SELECT * FROM reviewer_calibration_rollup WHERE model_id = ? AND stratum_key = ?")
    .get(modelId, stratumKey);
  return row === undefined ? undefined : reviewerRow(row);
}

function contribution(input?: ReviewerContribution) {
  const weight = nonNegative(input?.weight ?? 0, "weight");
  return {
    weight,
    numerator: weight * unitInterval(input?.zBar ?? 0, "zBar"),
    confirmedHardNum: nonNegative(input?.confirmedHardNum ?? 0, "confirmedHardNum"),
    otherBlockNum: nonNegative(input?.otherBlockNum ?? 0, "otherBlockNum"),
  };
}

function rebase(
  total: number,
  old: number,
  next: number,
  storedDecay: number,
  eventDecay: number,
): number {
  const aged = total * storedDecay;
  const removed = old * eventDecay;
  const residual = aged - removed;
  if (residual < -4 * Number.EPSILON * Math.max(aged, removed))
    throw new RangeError("Previous PR contribution exceeds the stored rollup");
  return nonNegative(Math.max(0, residual) + next * eventDecay, "reviewer rollup total");
}

// Weights include the caller's epoch multiplier and are measured at nowMs.
// The rollup keeps the sums at lastEventMs and decays them as its reference time advances.
export function recordReviewerPrSummary(
  store: StateStore,
  input: ReviewerCalibrationInput,
): ReviewerCalibration {
  const { modelId, stratumKey, snapshotEpoch, nowMs } = input;
  assertNonEmptyText(modelId, "modelId");
  assertNonEmptyText(stratumKey, "stratumKey");
  assertNonEmptyText(snapshotEpoch, "snapshotEpoch");
  assertNonNegativeInt(nowMs, "nowMs");
  const factor = positive(input.eProcessFactor ?? 1, "eProcessFactor");
  const next = contribution(input);
  const old = contribution(input.previous);
  return store.tx((db) => {
    const existing = getReviewerInTx(db, modelId, stratumKey);
    const lastEventMs = Math.max(nowMs, existing?.lastEventMs ?? nowMs);
    const storedDecay = 2 ** (((existing?.lastEventMs ?? nowMs) - lastEventMs) / HALF_LIFE_MS);
    const eventDecay = 2 ** ((nowMs - lastEventMs) / HALF_LIFE_MS);
    const replace = (total: number | undefined, prior: number, updated: number) =>
      rebase(total ?? 0, prior, updated, storedDecay, eventDecay);
    const row = db
      .prepare(`
      INSERT INTO reviewer_calibration_rollup VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(model_id, stratum_key) DO UPDATE SET
        snapshot_epoch = excluded.snapshot_epoch, eff_pr_weight = excluded.eff_pr_weight,
        overseverity_num = excluded.overseverity_num, confirmed_hard_num = excluded.confirmed_hard_num,
        other_block_num = excluded.other_block_num, e_process_value = excluded.e_process_value,
        last_event_ms = excluded.last_event_ms
      RETURNING *
    `)
      .get(
        modelId,
        stratumKey,
        nowMs < lastEventMs ? (existing?.snapshotEpoch ?? snapshotEpoch) : snapshotEpoch,
        replace(existing?.effPrWeight, old.weight, next.weight),
        replace(existing?.overseverityNum, old.numerator, next.numerator),
        replace(existing?.confirmedHardNum, old.confirmedHardNum, next.confirmedHardNum),
        replace(existing?.otherBlockNum, old.otherBlockNum, next.otherBlockNum),
        positive((existing?.eProcessValue ?? 1) * factor, "e_process_value"),
        lastEventMs,
      );
    if (row === undefined) throw new Error("Calibration write returned no row");
    return reviewerRow(row);
  });
}

export function getReviewerCalibration(
  store: StateReader,
  modelId: string,
  stratumKey: string,
): ReviewerCalibration | undefined {
  assertNonEmptyText(modelId, "modelId");
  assertNonEmptyText(stratumKey, "stratumKey");
  return store.read((db) => getReviewerInTx(db, modelId, stratumKey));
}

export function listReviewerCalibrations(
  store: StateReader,
  modelId: string,
): ReviewerCalibration[] {
  assertNonEmptyText(modelId, "modelId");
  const sql = "SELECT * FROM reviewer_calibration_rollup WHERE model_id = ? ORDER BY stratum_key";
  return store.read((db) => db.prepare(sql).all(modelId).map(reviewerRow));
}

function validateOrchestratorKey(actorModel: string, findingTier: unknown): void {
  assertNonEmptyText(actorModel, "actorModel");
  if (findingTier !== "hard" && findingTier !== "soft") throw new RangeError("Invalid findingTier");
}

function getAbuseInTx(
  db: DatabaseSync,
  actorModel: string,
  findingTier: FindingTier,
): OrchestratorAbuseRollup | undefined {
  const row = db
    .prepare(
      "SELECT * FROM orchestrator_adjudication_rollup WHERE actor_model = ? AND finding_tier = ?",
    )
    .get(actorModel, findingTier);
  if (row === undefined) return undefined;
  return {
    actorModel,
    findingTier,
    totalOpportunities: nonNegative(row.total_opportunities, "total_opportunities"),
    downgradedCount: nonNegative(row.downgraded_count, "downgraded_count"),
    auditedCount: readCount(row.audited_count, "audited_count"),
    confirmedMisses: readCount(row.confirmed_misses, "confirmed_misses"),
    eProcessAbuse: positive(row.e_process_abuse, "e_process_abuse"),
    lastEventMs: readCount(row.last_event_ms, "last_event_ms"),
  };
}

type AbuseDelta = Pick<
  OrchestratorAbuseRollup,
  "totalOpportunities" | "downgradedCount" | "auditedCount" | "confirmedMisses"
>;

function recordAbuseDelta(
  store: StateStore,
  input: OrchestratorEvent,
  delta: AbuseDelta,
): OrchestratorAbuseRollup {
  const { actorModel, findingTier, nowMs } = input;
  validateOrchestratorKey(actorModel, findingTier);
  assertNonNegativeInt(nowMs, "nowMs");
  const factor = positive(input.eProcessFactor ?? 1, "eProcessFactor");
  return store.tx((db) => {
    const existing = getAbuseInTx(db, actorModel, findingTier);
    const next = {
      actorModel,
      findingTier,
      totalOpportunities: nonNegative(
        (existing?.totalOpportunities ?? 0) + delta.totalOpportunities,
        "total_opportunities",
      ),
      downgradedCount: nonNegative(
        (existing?.downgradedCount ?? 0) + delta.downgradedCount,
        "downgraded_count",
      ),
      auditedCount: assertSafeAdd(existing?.auditedCount ?? 0, delta.auditedCount, "audited_count"),
      confirmedMisses: assertSafeAdd(
        existing?.confirmedMisses ?? 0,
        delta.confirmedMisses,
        "confirmed_misses",
      ),
      eProcessAbuse: positive((existing?.eProcessAbuse ?? 1) * factor, "e_process_abuse"),
      lastEventMs: Math.max(existing?.lastEventMs ?? 0, nowMs),
    };
    db.prepare(`
      INSERT INTO orchestrator_adjudication_rollup VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(actor_model, finding_tier) DO UPDATE SET
        total_opportunities = excluded.total_opportunities, downgraded_count = excluded.downgraded_count,
        audited_count = excluded.audited_count, confirmed_misses = excluded.confirmed_misses,
        e_process_abuse = excluded.e_process_abuse, last_event_ms = excluded.last_event_ms
    `).run(
      actorModel,
      findingTier,
      next.totalOpportunities,
      next.downgradedCount,
      next.auditedCount,
      next.confirmedMisses,
      next.eProcessAbuse,
      next.lastEventMs,
    );
    return next;
  });
}

export function recordOrchestratorOpportunity(
  store: StateStore,
  input: OrchestratorOpportunityInput,
): OrchestratorAbuseRollup {
  const weight = nonNegative(input.weight ?? 1, "weight");
  if (typeof input.downgraded !== "boolean") throw new TypeError("downgraded must be boolean");
  return recordAbuseDelta(store, input, {
    totalOpportunities: weight,
    downgradedCount: input.downgraded ? weight : 0,
    auditedCount: 0,
    confirmedMisses: 0,
  });
}

export function recordOrchestratorAuditOutcome(
  store: StateStore,
  input: OrchestratorAuditOutcomeInput,
): OrchestratorAbuseRollup {
  if (!["upheld", "overturned"].includes(input.outcome))
    throw new RangeError("Invalid audit outcome");
  return recordAbuseDelta(store, input, {
    totalOpportunities: 0,
    downgradedCount: 0,
    auditedCount: 1,
    confirmedMisses: input.outcome === "overturned" ? 1 : 0,
  });
}

export function getOrchestratorAbuseRollup(
  store: StateReader,
  actorModel: string,
  findingTier: FindingTier,
): OrchestratorAbuseRollup | undefined {
  validateOrchestratorKey(actorModel, findingTier);
  return store.read((db) => getAbuseInTx(db, actorModel, findingTier));
}
