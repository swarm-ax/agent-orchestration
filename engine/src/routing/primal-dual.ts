export type PoolClass = "shared" | "emergency" | "metered" | "fast";

export interface RoutingPool {
  readonly id: string;
  readonly poolClass: PoolClass;
  readonly capacity: number;
  readonly remaining: number;
  readonly safePaceRatio: number;
  readonly reserveRatio?: number;
}

export interface PoolObservation {
  readonly poolId: string;
  readonly usageRatio: number;
  readonly shadowPrice?: number;
}

const DEFAULT_RESERVE_RATIO = 0.2;
const DEFAULT_STEP_SIZE = 1;

function nonNegative(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function ratio(value: number): boolean {
  return nonNegative(value) && value <= 1;
}

/** Update one projected dual variable per shared pool from its aggregate usage. */
export function updateShadowPrices(
  pools: readonly RoutingPool[],
  observations: readonly PoolObservation[],
  stepSize = DEFAULT_STEP_SIZE,
): ReadonlyMap<string, number> {
  const observed = new Map(observations.map((observation) => [observation.poolId, observation]));
  return new Map(
    pools.map((pool) => [pool.id, updatePoolPrice(pool, observed.get(pool.id), stepSize)]),
  );
}

function updatePoolPrice(
  pool: RoutingPool,
  observation: PoolObservation | undefined,
  stepSize: number,
): number {
  if (pool.poolClass !== "shared") return 0;
  const previous = observation?.shadowPrice ?? 0;
  const price = nonNegative(previous) ? previous : 0;
  if (
    !observation ||
    !ratio(observation.usageRatio) ||
    !ratio(pool.safePaceRatio) ||
    !nonNegative(stepSize)
  ) {
    return price;
  }

  const updated = price + stepSize * (observation.usageRatio - pool.safePaceRatio);
  return Math.max(0, Math.min(Number.MAX_VALUE, updated));
}

/** Costs and remaining capacity use the same units. Null marks a pool that cannot admit the dispatch. */
export function scorePoolAdjusted(
  baseScore: number,
  pool: RoutingPool,
  effortCost: number,
  shadowPrice: number,
  isSoleCapable: boolean,
): number | null {
  const reserveRatio = pool.reserveRatio ?? DEFAULT_RESERVE_RATIO;
  if (!Number.isFinite(baseScore) || !nonNegative(effortCost) || !nonNegative(shadowPrice))
    return null;
  if (!nonNegative(pool.capacity) || !nonNegative(pool.remaining) || pool.remaining > pool.capacity)
    return null;
  if (!ratio(reserveRatio) || effortCost > pool.remaining) return null;
  if (isSoleCapable && pool.remaining - effortCost < pool.capacity * reserveRatio) return null;

  if (isSoleCapable || pool.poolClass !== "shared") return baseScore;
  const adjusted = baseScore - effortCost * shadowPrice;
  return Math.max(-Number.MAX_VALUE, adjusted);
}
