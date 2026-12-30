export type WeightedShare = {
  readonly weight: number;
  readonly limit: number;
};

const DEMAND_EPSILON = 1e-6;

export function waterFill(pool: number, shares: readonly WeightedShare[]): number[] {
  const pending = shares
    .map(({ weight, limit }, index) => ({ weight: Math.max(DEMAND_EPSILON, weight), limit, index }))
    .sort((a, b) => a.limit / a.weight - b.limit / b.weight);
  const result = shares.map(() => 0);
  let total = 0;
  const suffixWeights = pending
    .toReversed()
    .map((share) => (total += share.weight))
    .reverse();
  let remaining = pool;
  let firstUncapped = 0;
  for (const [index, share] of pending.entries()) {
    if (share.limit > remaining * (share.weight / (suffixWeights[index] ?? share.weight))) break;
    result[share.index] = share.limit;
    remaining = Math.max(0, remaining - share.limit);
    firstUncapped++;
  }
  const weight = suffixWeights[firstUncapped] ?? 1;
  for (const share of pending.slice(firstUncapped)) {
    result[share.index] = Math.min(share.limit, remaining * (share.weight / weight));
  }
  return result;
}
