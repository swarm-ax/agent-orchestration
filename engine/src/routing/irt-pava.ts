export interface RaschItem {
  readonly difficulty: number;
  /** Binary outcome or an MNAR-corrected pseudo-outcome in [0, 1]. */
  readonly outcome: number;
  /** MNAR inclusion weight. Zero excludes the observation. */
  readonly weight?: number;
}

const ABILITY_BOUND = 12;
const FIT_ITERATIONS = 48;

function abilityGradient(items: readonly RaschItem[], ability: number): number {
  let gradient = -ability; // Unit L2 penalty gives a unique, finite optimum.
  for (const { difficulty, outcome, weight = 1 } of items) {
    const probability = 1 / (1 + Math.exp(difficulty - ability));
    gradient += weight * (outcome - probability);
  }
  return gradient;
}

/** Fit a regularized Rasch ability on [-12, 12], with fixed-iteration bisection. */
export function fitRaschAbility(items: readonly RaschItem[]): number {
  let totalWeight = 0;
  for (const { difficulty, outcome, weight = 1 } of items) {
    totalWeight += weight;
    if (
      !Number.isFinite(difficulty) ||
      !(outcome >= 0 && outcome <= 1) ||
      weight < 0 ||
      !Number.isFinite(totalWeight)
    ) {
      throw new RangeError("Invalid Rasch difficulty, outcome, or weight");
    }
  }
  if (totalWeight === 0) return 0;

  let lower = -ABILITY_BOUND;
  let upper = ABILITY_BOUND;
  for (let iteration = 0; iteration < FIT_ITERATIONS; iteration += 1) {
    const midpoint = (lower + upper) / 2;
    const gradient = abilityGradient(items, midpoint);
    if (gradient === 0) return midpoint;
    if (gradient > 0) lower = midpoint;
    else upper = midpoint;
  }
  return (lower + upper) / 2;
}

interface Block {
  mean: number;
  weight: number;
  count: number;
}

function poolViolators(blocks: Block[], current: Block): void {
  let pooled = current;
  for (
    let previous = blocks.at(-1);
    previous && previous.mean > pooled.mean;
    previous = blocks.at(-1)
  ) {
    blocks.pop();
    const weight = previous.weight + pooled.weight;
    if (!Number.isFinite(weight))
      throw new RangeError("PAVA pooled weight exceeds the finite range");
    const mean =
      previous.mean * (previous.weight / weight) + pooled.mean * (pooled.weight / weight);
    pooled = {
      mean: Math.min(previous.mean, Math.max(pooled.mean, mean)),
      weight,
      count: previous.count + pooled.count,
    };
  }
  blocks.push(pooled);
}

/** Effort levels are unique labels supplied in ascending effort order. */
export function enforcePavaMonotonicity(
  effortLevels: readonly (string | number)[],
  values: readonly number[],
  weights?: readonly number[],
): number[] {
  if (effortLevels.length !== values.length || (weights && weights.length !== values.length)) {
    throw new RangeError("PAVA inputs must have the same length");
  }
  if (new Set(effortLevels).size !== effortLevels.length) {
    throw new RangeError("PAVA effort levels must be unique");
  }

  const blocks: Block[] = [];
  for (const [index, value] of values.entries()) {
    const weight = weights?.[index] ?? 1;
    if (!Number.isFinite(value) || !Number.isFinite(weight) || weight <= 0) {
      throw new RangeError("PAVA requires finite values and positive finite weights");
    }
    poolViolators(blocks, { mean: value, weight, count: 1 });
  }
  return blocks.flatMap(({ count, mean }) => Array.from({ length: count }, () => mean));
}
