const DEFECT_CLASSES = [
  "regression-vs-base",
  "security",
  "data-loss",
  "false-pass",
  "hang",
  "ci-fail",
] as const;

export type DefectClass = (typeof DEFECT_CLASSES)[number];
export type DefectVector = Readonly<Partial<Record<DefectClass, number>>>;
export type ReviewStage = 1 | 2 | 3 | 4 | 5 | 6;

export interface ComplementarityReviewer {
  readonly id: string;
  readonly stage: ReviewStage;
  readonly tierEligible: boolean;
  /** One row of the reviewer-by-defect matrix, with detection probabilities in [0, 1]. */
  readonly probabilities: DefectVector;
}

function probability(reviewer: ComplementarityReviewer, defect: DefectClass): number {
  const value = reviewer.probabilities[defect] ?? 0;
  if (!(value >= 0 && value <= 1)) throw new RangeError("Invalid defect probability");
  return value;
}

function marginal(reviewer: ComplementarityReviewer, uncovered: readonly number[]): number {
  return DEFECT_CLASSES.reduce(
    (gain, defect, index) => gain + (uncovered[index] ?? 0) * probability(reviewer, defect),
    0,
  );
}

function preferReviewer(
  candidate: ComplementarityReviewer,
  best: ComplementarityReviewer,
  uncovered: readonly number[],
): boolean {
  if (candidate.stage !== best.stage) return candidate.stage < best.stage;
  const gain = marginal(candidate, uncovered);
  const bestGain = marginal(best, uncovered);
  return gain === bestGain ? candidate.id < best.id : gain > bestGain;
}

/** Return up to budget additional reviewers. Stage takes precedence over marginal coverage. */
export function selectSubmodularReviewers(
  candidates: readonly ComplementarityReviewer[],
  selected: readonly ComplementarityReviewer[],
  taskRiskWeights: DefectVector,
  budget: number,
): ComplementarityReviewer[] {
  if (!Number.isSafeInteger(budget) || budget < 0) throw new RangeError("Invalid reviewer budget");

  const picked: ComplementarityReviewer[] = [];
  const used = new Set(selected.map(({ id }) => id));
  let stageFloor = selected.reduce((last, reviewer) => Math.max(last, reviewer.stage), 1);
  const weights = DEFECT_CLASSES.map((defect) => taskRiskWeights[defect] ?? 0);
  if (weights.some((weight) => !Number.isFinite(weight) || weight < 0)) {
    throw new RangeError("Invalid defect risk weight");
  }
  const scale = Math.max(1, ...weights);
  const remaining = candidates.filter(
    ({ stage, tierEligible }) =>
      tierEligible === true && Number.isInteger(stage) && stage >= stageFloor && stage <= 6,
  );

  while (picked.length < budget) {
    const uncovered = DEFECT_CLASSES.map((defect, index) =>
      [...selected, ...picked].reduce(
        (miss, reviewer) => miss * (1 - probability(reviewer, defect)),
        (weights[index] ?? 0) / scale,
      ),
    );
    let best: ComplementarityReviewer | undefined;
    for (const candidate of remaining) {
      if (candidate.stage < stageFloor || used.has(candidate.id)) continue;
      if (!best || preferReviewer(candidate, best, uncovered)) best = candidate;
    }
    if (!best) break;
    picked.push(best);
    used.add(best.id);
    stageFloor = best.stage;
  }

  return picked;
}
