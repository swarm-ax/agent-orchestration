import type {
  OrchestratorAbuseRollup,
  ReviewerCalibration,
} from "../state-store/calibration-rollups.ts";

export type AbuseReaction = {
  readonly flagged: boolean;
  readonly sampleRate: number;
  readonly maxHardAdjudications: number;
  readonly alert: boolean;
};

export function evaluateOrchestratorAbuse({
  eProcessAbuse,
  threshold = 10,
}: Pick<OrchestratorAbuseRollup, "eProcessAbuse"> & {
  readonly threshold?: number;
}): AbuseReaction {
  if (!Number.isFinite(threshold) || threshold < 1)
    throw new RangeError("threshold must be finite and at least 1");
  const flagged = eProcessAbuse >= threshold;
  return {
    flagged,
    sampleRate: flagged ? 0.5 : 0.15,
    maxHardAdjudications: flagged ? 0 : 2,
    alert: flagged,
  };
}

export type AuditOutcome = "upheld" | "overturned" | "confirmed_miss";

export type AbuseEProcessConfig = {
  readonly nullMissRate?: number;
  readonly alternativeMissRate?: number;
};

// The conditional expectation of this likelihood ratio is at most one when
// the conditional probability of a miss is at most nullMissRate.
export function updateAbuseEProcess(
  current: number,
  outcome: AuditOutcome,
  { nullMissRate = 0.1, alternativeMissRate = 0.4 }: AbuseEProcessConfig = {},
): number {
  if (!(nullMissRate > 0 && alternativeMissRate > nullMissRate && alternativeMissRate < 1))
    throw new RangeError("Expected 0 < nullMissRate < alternativeMissRate < 1");
  if (!Number.isFinite(current) || current < 0)
    throw new RangeError("Current e-value must be finite and non-negative");
  if (!["upheld", "overturned", "confirmed_miss"].includes(outcome))
    throw new RangeError("Invalid audit outcome");
  const factor =
    outcome === "upheld"
      ? (1 - alternativeMissRate) / (1 - nullMissRate)
      : alternativeMissRate / nullMissRate;
  if (!Number.isFinite(factor)) throw new RangeError("Miss-rate ratio must be finite");
  // Keep zero absorbing and saturate overflow downwards to preserve the e-process.
  if (current === 0) return 0;
  const next = current * factor;
  return next < 2 ** -1022 ? 0 : Math.min(Number.MAX_VALUE, next);
}

export function formatReviewerCalibrationTable(rows: readonly ReviewerCalibration[]): string {
  const header = "Reviewer | Stratum | Effective PRs | OSI numerator | Hard | Other";
  const lines = rows.map((row) =>
    [
      row.modelId,
      row.stratumKey,
      row.effPrWeight.toFixed(2),
      row.overseverityNum.toFixed(2),
      row.confirmedHardNum.toFixed(2),
      row.otherBlockNum.toFixed(2),
    ]
      .map((cell) => cell.replaceAll("\r", " ").replaceAll("\n", " ").replaceAll("|", "\\|"))
      .join(" | "),
  );
  return [header, ...lines].join("\n");
}
