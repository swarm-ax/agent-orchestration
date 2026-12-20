import type { PoolClass } from "./primal-dual.ts";

export interface TtwInput {
  readonly inFlight: number;
  readonly concurrency: number;
  readonly meanMs: number;
  readonly varianceMs: number;
}

const NORMAL_P90 = 1.2815515655446004;

function requireNonNegative(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be finite and non-negative`);
  }
}

/** Approximate the P90 of the wait plus service time for the next dispatch. */
export function estimateTtwP90({ inFlight, concurrency, meanMs, varianceMs }: TtwInput): number {
  if (
    !Number.isSafeInteger(inFlight) ||
    inFlight < 0 ||
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1
  ) {
    throw new RangeError("Invalid in-flight count or concurrency");
  }
  requireNonNegative(meanMs, "Mean duration");
  requireNonNegative(varianceMs, "Duration variance");

  const waves = 1 + Math.floor(inFlight / concurrency);
  // Scale variance by the number of service waves without dividing by a possibly zero mean.
  const spread = Math.sqrt(waves) * Math.sqrt(varianceMs);
  return Math.min(Number.MAX_VALUE, waves * meanMs + NORMAL_P90 * spread);
}

export interface ArenaOption {
  readonly id: string;
  readonly score: number;
  readonly estimatedCost: number;
  readonly estimatedLatencyMs: number;
}

export interface ArenaSnapshot {
  readonly options: readonly ArenaOption[];
  readonly taskShape?: Readonly<Record<string, number>>;
}

export interface ArenaEvent {
  readonly snapshot: ArenaSnapshot;
  readonly liveChoiceId: string;
}

export interface ShadowRouter {
  readonly id: string;
  /** Pure policy that returns the ID of an option in the supplied snapshot. */
  readonly choose: (snapshot: ArenaSnapshot) => string;
}

export interface ArenaResult {
  readonly routerId: string;
  wins: number;
  ties: number;
  losses: number;
  estimatedCostDelta: number;
  estimatedLatencyDeltaMs: number;
}

function freezeSnapshot(snapshot: ArenaSnapshot): ArenaSnapshot {
  const { options, taskShape } = snapshot;
  for (const option of options) {
    if (!Number.isFinite(option.score)) throw new RangeError("Invalid arena option score");
    requireNonNegative(option.estimatedCost, "Estimated cost");
    requireNonNegative(option.estimatedLatencyMs, "Estimated latency");
  }
  if (new Set(options.map(({ id }) => id)).size !== options.length) {
    throw new RangeError("Arena option IDs must be unique");
  }
  return Object.freeze({
    options: Object.freeze(options.map((option) => Object.freeze({ ...option }))),
    ...(taskShape && { taskShape: Object.freeze({ ...taskShape }) }),
  });
}

function recordComparison(result: ArenaResult, live: ArenaOption, shadow: ArenaOption): void {
  if (shadow.score > live.score) result.wins += 1;
  else if (shadow.score < live.score) result.losses += 1;
  else result.ties += 1;

  result.estimatedCostDelta += shadow.estimatedCost - live.estimatedCost;
  result.estimatedLatencyDeltaMs += shadow.estimatedLatencyMs - live.estimatedLatencyMs;
  if (
    !Number.isFinite(result.estimatedCostDelta) ||
    !Number.isFinite(result.estimatedLatencyDeltaMs)
  ) {
    throw new RangeError("Arena delta exceeds the finite range");
  }
}

/** Compare each pure policy with the live choice using the same immutable snapshots. */
export function evaluateShadowArena(
  events: readonly ArenaEvent[],
  candidateRouters: readonly ShadowRouter[],
): ArenaResult[] {
  const rounds = events.map(({ snapshot, liveChoiceId }) => {
    const frozen = freezeSnapshot(snapshot);
    const options = new Map(frozen.options.map((option) => [option.id, option]));
    const live = options.get(liveChoiceId);
    if (!live) throw new RangeError("Live choice is absent from the arena snapshot");
    return { frozen, options, live };
  });

  return candidateRouters.map(({ id, choose }) => {
    const result: ArenaResult = {
      routerId: id,
      wins: 0,
      ties: 0,
      losses: 0,
      estimatedCostDelta: 0,
      estimatedLatencyDeltaMs: 0,
    };
    for (const { frozen, options, live } of rounds) {
      const shadow = options.get(choose(frozen));
      if (!shadow) throw new RangeError("Shadow choice is absent from the arena snapshot");
      recordComparison(result, live, shadow);
    }
    return result;
  });
}

export interface SurplusAuditInput {
  readonly mode?: "off" | "on";
  readonly isExpiringQuota: boolean;
  readonly remainingRatio: number;
  readonly emergency: boolean;
  readonly metered?: boolean;
  readonly poolClass?: PoolClass;
}

export function shouldRunFreeSurplusAudit({
  mode = "off",
  isExpiringQuota,
  remainingRatio,
  emergency,
  metered = false,
  poolClass = "shared",
}: SurplusAuditInput): boolean {
  return (
    mode === "on" &&
    isExpiringQuota === true &&
    emergency === false &&
    metered === false &&
    poolClass === "shared" &&
    remainingRatio > 0 &&
    remainingRatio <= 1
  );
}

export interface LinUcbInput {
  readonly mean: readonly number[];
  /** Symmetric posterior covariance of the ridge coefficients. */
  readonly covariance: readonly (readonly number[])[];
  readonly features: readonly number[];
  readonly alpha: number;
}

function covarianceProjection(
  covariance: LinUcbInput["covariance"],
  features: LinUcbInput["features"],
): number {
  let variance = 0;
  let absSum = 0;
  for (const [index, row] of covariance.entries()) {
    if (row.length !== features.length) throw new RangeError("Invalid covariance dimensions");
    const feature = features[index] ?? 0;
    for (const [column, value] of row.entries()) {
      if (
        !Number.isFinite(value) ||
        value !== covariance[column]?.[index] ||
        (index === column && value < 0)
      ) {
        throw new RangeError("Invalid covariance entry");
      }
      const term = feature * value * (features[column] ?? 0);
      variance += term;
      absSum += Math.abs(term);
    }
  }
  // Summing n² terms can leave a small negative residual after cancellation.
  const tolerance = absSum * Number.EPSILON * features.length ** 2;
  if (variance < 0 && Number.isFinite(tolerance) && -variance <= tolerance) return 0;
  requireNonNegative(variance, "Projected variance");
  return variance;
}

/** Return the ridge posterior UCB residual, clipped to [-1, 1]. */
export function computeLinUcbScore({ mean, covariance, features, alpha }: LinUcbInput): number {
  requireNonNegative(alpha, "LinUCB confidence multiplier");
  if (
    features.length === 0 ||
    mean.length !== features.length ||
    covariance.length !== features.length ||
    features.some((value) => !Number.isFinite(value)) ||
    mean.some((value) => !Number.isFinite(value))
  ) {
    throw new RangeError("Invalid LinUCB feature or coefficient vector");
  }
  const prediction = mean.reduce((sum, value, index) => sum + value * (features[index] ?? 0), 0);
  const score = prediction + alpha * Math.sqrt(covarianceProjection(covariance, features));
  if (!Number.isFinite(score)) throw new RangeError("LinUCB score exceeds the finite range");
  return Math.min(1, Math.max(-1, score));
}

export interface ConformalEscalationInput {
  readonly score: number;
  /** Calibration quantile for the requested miscoverage level alpha. */
  readonly threshold: number;
  readonly alpha: number;
}

export function evaluateConformalEscalation({
  score,
  threshold,
  alpha,
}: ConformalEscalationInput): boolean {
  if (!Number.isFinite(score) || !Number.isFinite(threshold) || !(alpha > 0 && alpha < 1)) {
    throw new RangeError("Invalid conformal score, calibrated threshold, or miscoverage level");
  }
  return score > threshold;
}
