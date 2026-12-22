export interface Outcome {
  scenario: string;
  passed: number;
  trials: number;
}

export function passK(outcome: Outcome, k: number): number {
  if (outcome.trials < k) throw new Error(`action: run at least ${k} trials per scenario`);
  let result = 1;
  for (let index = 0; index < k; index += 1)
    result *= (outcome.passed - index) / (outcome.trials - index);
  return Math.max(result, 0);
}

export function aggregate(outcomes: Outcome[], k: number): number {
  if (outcomes.length === 0) return 0;
  return outcomes.reduce((sum, outcome) => sum + passK(outcome, k), 0) / outcomes.length;
}

export interface Comparison {
  a: number;
  b: number;
  difference: number;
  standardError: number;
  within: boolean;
}

export function compare(a: Outcome[], b: Outcome[], k: number): Comparison {
  const left = aggregate(a, k);
  const right = aggregate(b, k);
  const total = a.length + b.length;
  const pooled = total === 0 ? 0 : (left * a.length + right * b.length) / total;
  const standardError =
    a.length === 0 || b.length === 0
      ? 0
      : Math.sqrt(pooled * (1 - pooled) * (1 / a.length + 1 / b.length));
  const difference = left - right;
  return {
    a: left,
    b: right,
    difference,
    standardError,
    within: Math.abs(difference) <= standardError,
  };
}

export function flips(before: Outcome[], after: Outcome[]): string[] {
  const later = new Map(after.map((outcome) => [outcome.scenario, outcome]));
  return before
    .filter((outcome) => {
      const next = later.get(outcome.scenario);
      if (next === undefined) return false;
      const was = outcome.passed === outcome.trials;
      const now = next.passed === 0;
      const lost = outcome.passed === 0;
      return (was && now) || (lost && next.passed === next.trials);
    })
    .map((outcome) => outcome.scenario);
}
