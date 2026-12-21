export interface Outcome {
  scenario: string;
  passed: number;
  trials: number;
}

function choose(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let result = 1;
  for (let index = 1; index <= k; index += 1) result = (result * (n - k + index)) / index;
  return result;
}

export function passK(outcome: Outcome, k: number): number {
  if (outcome.trials < k) throw new Error(`action: run at least ${k} trials per scenario`);
  return choose(outcome.passed, k) / choose(outcome.trials, k);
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
  const pooled = (left + right) / 2;
  const count = Math.min(a.length, b.length);
  const standardError = count === 0 ? 0 : Math.sqrt((2 * pooled * (1 - pooled)) / count);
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
