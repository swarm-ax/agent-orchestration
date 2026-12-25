// Pure anytime-valid BettingSREDetector and PageCUSUM (orch_sequential.py parity).
export type DetectorTimestamp = string | number | null;
export const DEFAULT_KELLY_FRACTIONS: readonly number[] = [0.25, 0.5, 0.75];
export const DEFAULT_SR_THRESHOLD = 200.0;
const MAX_EXP_ARG = 709.0;

export type PageCUSUMDict = { arms: number; cusum_logs: number[]; start_ts: DetectorTimestamp[] };
export type BettingSREDetectorDict = {
  theta0: number;
  fractions: number[];
  threshold: number;
  n: number;
  sr_log_r: (number | null)[];
  cusum: PageCUSUMDict;
};

function checkNum(v: unknown, name: string, lo?: number, hi?: number, strict = false): number {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new RangeError(`${name} not finite`);
  if (
    (lo !== undefined && (strict ? v <= lo : v < lo)) ||
    (hi !== undefined && (strict ? v >= hi : v > hi))
  )
    throw new RangeError(`${name} out of bounds`);
  return v;
}

const checkInt = (v: unknown, name: string, min = 0): number => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min)
    throw new RangeError(`${name} bad int`);
  return v;
};

const checkTs = (v: unknown): DetectorTimestamp => {
  if (v === null) return null;
  if (typeof v === "string") return v;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  throw new RangeError("invalid ts");
};

const checkLen = (len: number, expected: number, name: string): void => {
  if (len !== expected) throw new RangeError(`${name} arm count mismatch`);
};

function logMeanExp(values: readonly (number | null)[]): number | null {
  let top = Number.NEGATIVE_INFINITY;
  for (const v of values) if (v !== null && v > top) top = v;
  if (top === Number.NEGATIVE_INFINITY) return null;
  let sum = 0;
  for (const v of values) if (v !== null) sum += Math.exp(v - top);
  return top + Math.log(sum / values.length);
}

export class PageCUSUM {
  readonly arms: number;
  cusumLogs: number[];
  startTs: DetectorTimestamp[];

  constructor(arms = 3) {
    this.arms = checkInt(arms, "arms", 1);
    this.cusumLogs = Array.from({ length: this.arms }, (): number => 0);
    this.startTs = Array.from({ length: this.arms }, (): DetectorTimestamp => null);
  }

  update(logFactors: readonly number[], ts: DetectorTimestamp): void {
    checkLen(logFactors.length, this.arms, "log_factors");
    const tsVal = checkTs(ts);
    for (let i = 0; i < this.arms; i += 1) {
      const val = checkNum(logFactors[i], "log_factors");
      const prev = this.cusumLogs[i] ?? 0;
      if (prev <= 0) {
        this.cusumLogs[i] = val;
        this.startTs[i] = tsVal;
      } else this.cusumLogs[i] = prev + val;
    }
  }

  changePoint(armScores?: readonly (number | null)[], requirePositive = true): DetectorTimestamp {
    if (armScores !== undefined) checkLen(armScores.length, this.arms, "arm_scores");
    let bestScore: number | undefined;
    let bestIdx = -1;
    for (let i = 0; i < this.arms; i += 1) {
      const score = armScores !== undefined ? (armScores[i] ?? null) : (this.cusumLogs[i] ?? 0);
      if (score === null || (requirePositive && (this.cusumLogs[i] ?? 0) <= 0)) continue;
      if (bestScore === undefined || score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    return bestIdx < 0 ? null : (this.startTs[bestIdx] ?? null);
  }

  get maxCusum(): number {
    return Math.max(0, ...this.cusumLogs);
  }
  reset(): void {
    this.cusumLogs.fill(0);
    this.startTs.fill(null);
  }
  toDict(): PageCUSUMDict {
    return { arms: this.arms, cusum_logs: [...this.cusumLogs], start_ts: [...this.startTs] };
  }

  static fromDict(data: PageCUSUMDict): PageCUSUM {
    const obj = new PageCUSUM(data.arms);
    checkLen(data.cusum_logs.length, obj.arms, "cusum_logs");
    checkLen(data.start_ts.length, obj.arms, "start_ts");
    obj.cusumLogs = data.cusum_logs.map((v) => checkNum(v, "cusum_logs"));
    obj.startTs = data.start_ts.map((v): DetectorTimestamp => checkTs(v));
    return obj;
  }
}

export class BettingSREDetector {
  readonly theta0: number;
  readonly fractions: readonly number[];
  readonly threshold: number;
  readonly etas: readonly number[];
  n = 0;
  srLogR: (number | null)[];
  cusum: PageCUSUM;

  constructor(
    theta0: number,
    fractions: readonly number[] = DEFAULT_KELLY_FRACTIONS,
    threshold: number = DEFAULT_SR_THRESHOLD,
  ) {
    this.theta0 = checkNum(theta0, "theta0", 0, 1, true);
    if (fractions.length === 0) throw new RangeError("fractions must be non-empty");
    this.fractions = fractions.map((v) => checkNum(v, "fractions", 0, 1, true));
    this.threshold = checkNum(threshold, "threshold", 0, undefined, true);
    const denom = Math.max(this.theta0, 0.25);
    const cap = 0.8 / this.theta0;
    this.etas = this.fractions.map((f) => Math.min(cap, f / denom));
    this.srLogR = Array.from({ length: this.etas.length }, (): number | null => null);
    this.cusum = new PageCUSUM(this.etas.length);
  }

  update(z: number, ts: DetectorTimestamp = null): number {
    const delta = checkNum(z, "z", 0, 1) - this.theta0;
    const logFactors = this.etas.map((eta) => Math.log1p(eta * delta));
    this.cusum.update(logFactors, checkTs(ts ?? this.n + 1));
    for (let i = 0; i < logFactors.length; i += 1) {
      const lf = logFactors[i] ?? 0;
      const prev = this.srLogR[i] ?? null;
      this.srLogR[i] =
        prev === null
          ? lf
          : (prev >= 0 ? prev + Math.log1p(Math.exp(-prev)) : Math.log1p(Math.exp(prev))) + lf;
    }
    this.n += 1;
    return this.stat;
  }

  get stat(): number {
    const lv = logMeanExp(this.srLogR);
    return lv === null ? 0 : lv > MAX_EXP_ARG ? Number.POSITIVE_INFINITY : Math.exp(lv);
  }
  get triggered(): boolean {
    return this.stat >= this.threshold;
  }
  get changePoint(): DetectorTimestamp {
    return this.n === 0 ? null : this.cusum.changePoint(undefined, false);
  }
  reset(): void {
    this.n = 0;
    this.srLogR.fill(null);
    this.cusum.reset();
  }
  toDict(): BettingSREDetectorDict {
    return {
      theta0: this.theta0,
      fractions: [...this.fractions],
      threshold: this.threshold,
      n: this.n,
      sr_log_r: [...this.srLogR],
      cusum: this.cusum.toDict(),
    };
  }

  static fromDict(data: BettingSREDetectorDict): BettingSREDetector {
    const obj = new BettingSREDetector(data.theta0, data.fractions, data.threshold);
    obj.n = checkInt(data.n, "n");
    checkLen(data.sr_log_r.length, obj.etas.length, "sr_log_r");
    obj.srLogR = data.sr_log_r.map((v) => (v === null ? null : checkNum(v, "sr_log_r")));
    obj.cusum = PageCUSUM.fromDict(data.cusum);
    checkLen(obj.cusum.arms, obj.etas.length, "cusum");
    return obj;
  }
}

export function bettingSrEDetector(
  values: readonly number[],
  theta0: number,
  options?: { fractions?: readonly number[]; threshold?: number },
): BettingSREDetector {
  const det = new BettingSREDetector(theta0, options?.fractions, options?.threshold);
  for (const z of values) det.update(z);
  return det;
}
