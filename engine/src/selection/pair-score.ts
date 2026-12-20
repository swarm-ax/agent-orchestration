import {
  computeOverSeverityEb,
  type ReviewerCalibration,
} from "../state-store/calibration-rollups.ts";

export type SelectionStratum = "high:full" | "std:full" | "high:delta" | "std:delta";

export type PairScoreConfig = {
  readonly mu0?: number;
  readonly kappa0?: number;
  readonly lambda?: Partial<Record<SelectionStratum, number>>;
};

export type PairScoreInput = {
  readonly complementarityScore: number;
  readonly hardDefectRecall: number;
  readonly calibration?: Pick<ReviewerCalibration, "effPrWeight" | "overseverityNum">;
};

export type PairScore = {
  readonly pairScore: number;
  readonly osiHat: number;
  readonly osiPenalty: number;
  readonly passiveReviewerPenaltyExcluded: boolean;
};

export type ReviewerCandidate = PairScoreInput & {
  readonly stage: number;
  readonly tierEligible: boolean;
};

export function computePairScore(
  input: PairScoreInput,
  stratum: SelectionStratum,
  config: PairScoreConfig = {},
): PairScore {
  const { effPrWeight = 0, overseverityNum = 0 } = input.calibration ?? {};
  if (effPrWeight === 0 && overseverityNum !== 0)
    throw new RangeError("Over-severity numerator requires positive weight");
  const mu0 = config.mu0 ?? 0.15;
  const lambda = config.lambda?.[stratum] ?? (stratum.endsWith(":delta") ? 2.5 : 1);
  if (!Number.isFinite(lambda) || lambda < 0)
    throw new RangeError("lambda must be finite and non-negative");
  const { osiHat } = computeOverSeverityEb({
    mu0,
    kappa0: config.kappa0 ?? 8,
    prSummaries: [
      { weight: effPrWeight, zBar: effPrWeight === 0 ? 0 : overseverityNum / effPrWeight },
    ],
  });
  const passiveReviewerPenaltyExcluded = input.hardDefectRecall < 0.05;
  const osiPenalty = passiveReviewerPenaltyExcluded
    ? 0
    : Math.min(2.5, lambda * Math.max(0, osiHat - mu0));
  return {
    pairScore: input.complementarityScore - osiPenalty,
    osiHat,
    osiPenalty,
    passiveReviewerPenaltyExcluded,
  };
}

export function rankReviewerCandidates<T extends ReviewerCandidate>(
  candidates: readonly T[],
  stratum: SelectionStratum,
  config?: PairScoreConfig,
): (T & PairScore)[] {
  const baseline = candidates
    .map((candidate) => ({ ...candidate, ...computePairScore(candidate, stratum, config) }))
    .sort(
      (a, b) =>
        Number(b.tierEligible) - Number(a.tierEligible) ||
        a.stage - b.stage ||
        b.complementarityScore - a.complementarityScore,
    );
  const ranked: (T & PairScore)[] = [];
  let run: (T & PairScore)[] = [];
  const flush = () => {
    for (const candidate of run.sort((a, b) => b.pairScore - a.pairScore)) ranked.push(candidate);
    run = [];
  };
  // Keep the baseline order for every comparison involving a passive reviewer.
  // Sorting active runs separately preserves transitivity across those comparisons.
  for (const candidate of baseline) {
    const previous = run.at(-1);
    if (
      candidate.passiveReviewerPenaltyExcluded ||
      previous?.stage !== candidate.stage ||
      previous.tierEligible !== candidate.tierEligible
    )
      flush();
    if (candidate.passiveReviewerPenaltyExcluded) ranked.push(candidate);
    else run.push(candidate);
  }
  flush();
  return ranked;
}
