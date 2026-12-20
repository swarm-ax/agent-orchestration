export type DeltaRotationInput = {
  readonly effPrWeight: number;
  readonly l90Osi: number;
  readonly contrivedBlockOnCurrentPr: boolean;
  readonly alternativeAvailable: boolean;
  readonly currentStage: number;
  readonly alternativeStage?: number;
  readonly alternativeHardRecall?: number;
  readonly fleetMeanHardRecall: number;
  readonly alternativeQuotaCritical: boolean;
};

export type DeltaRotationReason =
  | "insufficient-overseverity-evidence"
  | "no-contrived-block-on-current-pr"
  | "no-equivalent-alternative"
  | "alternative-quota-not-clear";

export type DeltaRotationAdvisory = {
  readonly action: "keep-warm" | "rotate";
  readonly reasons: readonly DeltaRotationReason[];
};

function isRate(value: number | undefined): value is number {
  return value !== undefined && value >= 0 && value <= 1;
}

export function evaluateDeltaRotation(input: DeltaRotationInput): DeltaRotationAdvisory {
  const reasons: DeltaRotationReason[] = [];
  if (!(
    Number.isFinite(input.effPrWeight) &&
    input.effPrWeight >= 8 &&
    isRate(input.l90Osi) &&
    input.l90Osi > 0.35
  ))
    reasons.push("insufficient-overseverity-evidence");
  if (input.contrivedBlockOnCurrentPr !== true) reasons.push("no-contrived-block-on-current-pr");
  if (
    input.alternativeAvailable !== true ||
    !Number.isInteger(input.currentStage) ||
    input.currentStage !== input.alternativeStage ||
    !isRate(input.alternativeHardRecall) ||
    !isRate(input.fleetMeanHardRecall) ||
    input.alternativeHardRecall < input.fleetMeanHardRecall
  )
    reasons.push("no-equivalent-alternative");
  if (input.alternativeQuotaCritical !== false) reasons.push("alternative-quota-not-clear");
  return { action: reasons.length === 0 ? "rotate" : "keep-warm", reasons };
}
