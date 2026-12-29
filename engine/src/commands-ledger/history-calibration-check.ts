import { entryRole, parsePme } from "../commands/review/ledger-fields.ts";
import {
  calibrateRanking,
  quality,
  stampOf,
  type Candidate,
  type Dataset,
  type Row,
  type Sample,
} from "../outcomes/entry.ts";
import { modelsById } from "../outcomes/fit.ts";
import { append } from "../supervision/text.ts";
import type { calibrationInputs } from "./history-calibration-inputs.ts";
import { severe, strictFolds } from "./history-fold.ts";
import { deferNow, handled, type LedgerCommandResult } from "./types.ts";

type Inputs = ReturnType<typeof calibrationInputs>;
type Offer = Candidate & { rung: string };
type ParsedOffer = { candidate: Offer; demoted: number; priority: number; rest: number[] };
const unsafeInt = (v: unknown): boolean => typeof v === "number" && !Number.isSafeInteger(v);
const numCmp = (a: number, b: number): number => (a < b ? -1 : a > b ? 1 : 0);
type Receipt = { offers: Offer[]; complexity: string; risk: string };

export function digits(value: number, places: number): string {
  const scaled = value * 10 ** places;
  if (!Number.isFinite(value) || Math.abs(scaled - Math.floor(scaled) - 0.5) < 1e-4)
    return deferNow("calibration rounding boundary needs Python");
  return value.toFixed(places);
}

function mapping(raw: unknown): Row {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Row) : {};
}

function offer(
  raw: string,
  scores: Row,
  data: Inputs,
  models: ReturnType<typeof modelsById>,
): ParsedOffer | undefined {
  const parsed = parsePme(raw);
  if (parsed === undefined) return undefined;
  const [provider, spelling, effort] = parsed;
  const id = data.canonical(spelling);
  if (id === null) return undefined;
  const model = models.get(id);
  if (model === undefined) return undefined;
  if (!model.has("cost")) return deferNow("replay catalog cost needs Python");
  const detail = mapping(mapping(scores[raw]).calibration_replay);
  const { hard, tail, pacing, emergency } = detail;
  const surplus = typeof pacing === "number" ? pacing : mapping(pacing)["\0float"];
  if ([...(Array.isArray(hard) ? (hard as unknown[]) : []), tail].some(unsafeInt))
    deferNow("large replay integer needs Python");
  if (
    !Array.isArray(hard) ||
    hard.length !== 6 ||
    !hard.every((value) => typeof value === "number") ||
    ![0, 1].includes(hard[0] as number) ||
    typeof tail !== "number" ||
    tail < 0 ||
    typeof emergency !== "boolean" ||
    typeof surplus !== "number" ||
    Math.min(2.5, Math.max(0, surplus)) !== surplus
  )
    return undefined;
  const demoted = hard[0] as number;
  const priority = hard[1] ?? 0;
  const rest = [...hard.slice(2), -surplus, tail];
  return {
    demoted,
    priority,
    rest,
    candidate: {
      pair: `${provider}:${id}`,
      provider,
      id,
      pool: data.pool(provider),
      effort,
      key: [0, ...rest],
      emergency,
      surplus: model.get("cost") === "emergency" ? 0 : surplus,
      rung: raw,
    },
  };
}

function rankHardKeys(parsed: ParsedOffer[]): Offer[] {
  // Compress (handback_demoted, priority) to order-preserving ranks per receipt so
  // arbitrary safe-integer priorities never overflow the single packed key[0] slot.
  const sorted = [...parsed].sort(
    (a, b) => numCmp(a.demoted, b.demoted) || numCmp(a.priority, b.priority),
  );
  let rank = -1;
  let prevDemoted = NaN;
  let prevPriority = NaN;
  const ranks = new Map<ParsedOffer, number>();
  for (const entry of sorted) {
    if (entry.demoted !== prevDemoted || entry.priority !== prevPriority) {
      rank++;
      prevDemoted = entry.demoted;
      prevPriority = entry.priority;
    }
    ranks.set(entry, rank);
  }
  return parsed.map((entry) => ({
    ...entry.candidate,
    key: [ranks.get(entry) ?? 0, ...entry.rest],
  }));
}

function receipts(data: Inputs, rows: Row[], now: number) {
  const byStamp = new Map<number, Receipt[]>();
  const models = modelsById(data.catalog);
  let skipped = 0;
  for (const row of rows) {
    if (row.event !== "select-receipt" || entryRole(row) !== "implementer") continue;
    const stamp = stampOf(row.ts);
    const { complexity, risk, candidates } = row;
    if (
      stamp === undefined ||
      stamp > now ||
      typeof complexity !== "string" ||
      typeof risk !== "string" ||
      !["trivial", "standard", "hard", "frontier"].includes(complexity) ||
      !["low", "medium", "high"].includes(risk)
    )
      continue;
    const scores = mapping(row.score_breakdown);
    const names: unknown[] = Array.isArray(candidates) ? candidates : [];
    const parsedOffers: ParsedOffer[] = [];
    for (const name of names) {
      const candidate = typeof name === "string" ? offer(name, scores, data, models) : undefined;
      if (candidate === undefined) break;
      parsedOffers.push(candidate);
    }
    if (
      parsedOffers.length < 2 ||
      parsedOffers.length !== names.length ||
      parsedOffers[0]?.candidate.rung !== row.rung
    )
      skipped++;
    else append(byStamp, stamp, [{ offers: rankHardKeys(parsedOffers), complexity, risk }]);
  }
  return { byStamp, skipped };
}

function inverted(a: Offer, b: Offer): boolean {
  const at = a.key.slice(0, 5).findIndex((value, i) => value !== b.key[i]);
  return at >= 0 && (a.key[at] ?? 0) > (b.key[at] ?? 0);
}

const logLoss = (actual: number, raw: number): number => {
  const distance = Math.min(raw, 1 - raw);
  if (distance > 1e-12 && distance < 1e-4) deferNow("log-loss near an endpoint needs Python");
  const p = Math.min(1 - 1e-9, Math.max(1e-9, raw));
  return -actual * Math.log(p) - (1 - actual) * Math.log(1 - p);
};

export function checkCalibration(
  data: Inputs,
  dataset: Dataset,
  rows: Row[],
  now: number,
  covered: boolean,
  lines: string[],
): LedgerCommandResult {
  const preds = new Map<number, Sample[]>();
  for (const [sample, revert] of dataset.samples)
    if (
      (sample.state !== null || revert !== null) &&
      [sample.model, sample.effort, sample.complexity, sample.risk].every(Boolean)
    )
      append(preds, sample.started, [revert === null ? sample : severe(sample)]);
  const { byStamp, skipped } = receipts(data, rows, now);
  const advance = strictFolds(data, dataset);
  const times = [...new Set([...preds.keys(), ...byStamp.keys()])].sort((a, b) => a - b);
  const rungs = new Set<string>();
  let total = 0,
    n = 0,
    brier = 0,
    baseBrier = 0,
    loss = 0,
    baseLoss = 0;
  let flips = 0,
    decisions = 0,
    violations = 0;
  times.forEach((stamp) => {
    const fit = advance(stamp);
    for (const sample of preds.get(stamp) ?? []) {
      const model = sample.model ?? "";
      const effort = sample.effort ?? "";
      const est = fit.estimate(model, effort, [sample.complexity, sample.risk]);
      const base = quality(est.baseline);
      const score = fit.covered ? est.score : base;
      const actual = sample.softValue ?? [1, 0.5, 0][sample.state ?? 0] ?? 0;
      const weight = sample.weightFactor;
      n++;
      total += weight;
      rungs.add(JSON.stringify([model, effort]));
      violations += Number(![base, score].every((p) => Number.isFinite(p) && p >= 0 && p <= 1));
      brier += weight * (actual - score) ** 2;
      baseBrier += weight * (actual - base) ** 2;
      loss += weight * logLoss(actual, score);
      baseLoss += weight * logLoss(actual, base);
    }
    for (const { offers, complexity, risk } of byStamp.get(stamp) ?? []) {
      const { rows: ranked } = calibrateRanking(
        offers,
        fit,
        { complexity, risk, pacingMargin: data.pacingMargin, settings: data.settings },
        true,
      );
      flips += Number(ranked[0]?.rung !== offers[0]?.rung);
      violations += Number(
        ranked.some((row, index) => index > 0 && inverted(ranked[index - 1] as Offer, row)),
      );
      decisions++;
    }
  });
  lines.push(
    total > 0
      ? `walk-forward: ${n} predictions; Brier ${digits(brier / total, 4)} vs ${digits(baseBrier / total, 4)}; log-loss ${digits(loss / total, 4)} vs ${digits(baseLoss / total, 4)}`
      : "walk-forward: 0 predictions; Brier n/a; log-loss n/a",
  );
  const rate = decisions ? flips / decisions : 0;
  const flip = decisions ? `${digits(rate * 100, 1)}% (${flips}/${decisions})` : "n/a";
  lines.push(
    `flip rate: ${flip}; ${skipped} receipt(s) without replay inputs; invariant violations: ${violations}`,
  );
  if (violations) {
    lines.push("action: inspect calibration ledger evidence before enabling calibration");
    return handled(1, lines);
  }
  const eligible = n >= 30 && rungs.size >= 2 && covered && rate > 0 && rate <= 0.4;
  const brierGain = baseBrier / total - brier / total;
  const lossGain = baseLoss / total - loss / total;
  if (eligible && (Math.abs(brierGain - 0.005) < 1e-8 || Math.abs(lossGain) < 1e-8))
    deferNow("calibration evidence gate boundary needs Python");
  const ready = eligible && brierGain >= 0.005 && lossGain > 0;
  lines.push(`ok: calibration walk-forward check; evidence gates ${ready ? "passed" : "pending"}`);
  return handled(0, lines);
}
