import { entryRole, parsePme } from "../commands/review/ledger-fields.ts";
import {
  calibrateRanking,
  quality,
  stampOf,
  type Candidate,
  type Dataset,
  type Fit,
  type Row,
  type Sample,
} from "../outcomes/entry.ts";
import { Evidence, modelsById } from "../outcomes/fit.ts";
import { append } from "../supervision/text.ts";
import type { calibrationInputs } from "./history-calibration-inputs.ts";
import { deferNow, handled, type LedgerCommandResult } from "./types.ts";

type Inputs = ReturnType<typeof calibrationInputs>;
type Offer = Candidate & { rung: string };
const unsafeInt = (v: unknown): boolean => typeof v === "number" && !Number.isSafeInteger(v);
type Receipt = { offers: Offer[]; complexity: string; risk: string };

export function digits(value: number, places: number, decay = 1): string {
  const scaled = value * 10 ** places;
  if (
    !Number.isFinite(value) ||
    Math.abs(scaled - Math.floor(scaled) - 0.5) < Math.max(1e-4, scaled * (1 - decay))
  )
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
): Offer | undefined {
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
  const priority = hard[1] ?? 0;
  if (Math.abs(priority) > 1_000_000) deferNow("replay precedence needs Python");
  return {
    pair: `${provider}:${id}`,
    provider,
    id,
    pool: provider,
    effort,
    key: [(hard[0] as number) * 3_000_000 + priority, ...hard.slice(2), -surplus, tail],
    emergency,
    surplus: model.get("cost") === "emergency" ? 0 : surplus,
    rung: raw,
  };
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
    if (names.length > 64) deferNow("large receipt needs Python");
    const offers: Offer[] = [];
    for (const name of names) {
      const candidate = typeof name === "string" ? offer(name, scores, data, models) : undefined;
      if (candidate === undefined) break;
      offers.push(candidate);
    }
    if (offers.length < 2 || offers.length !== names.length || offers[0]?.rung !== row.rung)
      skipped++;
    else append(byStamp, stamp, [{ offers, complexity, risk }]);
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

function strictFolds(data: Inputs, dataset: Dataset) {
  const samples = dataset.samples.toSorted(([a], [b]) => a.observed - b.observed);
  const evidence = new Evidence(data.catalog, data.settings);
  let ref: number | undefined;
  let pos = 0;
  return (stamp: number): Fit => {
    ref ??= stamp;
    const elapsed = (stamp - ref) / 86_400_000_000 / data.settings.halfLife;
    if (elapsed > 256) deferNow("walk-forward reanchor needs Python");
    for (; pos < samples.length; pos++) {
      const sample = samples[pos]?.[0];
      if (sample === undefined || sample.observed >= stamp) break;
      evidence.add(sample, stamp, undefined, ref);
    }
    evidence.scale = 2 ** -elapsed;
    return evidence;
  };
}

export function checkCalibration(
  data: Inputs,
  dataset: Dataset,
  rows: Row[],
  now: number,
  covered: boolean,
  lines: string[],
): LedgerCommandResult {
  if (dataset.samples.length > 2048) deferNow("large walk-forward fold needs Python");
  const preds = new Map<number, Sample[]>();
  for (const [sample] of dataset.samples)
    if (
      sample.state !== null &&
      [sample.model, sample.effort, sample.complexity, sample.risk].every(Boolean)
    )
      append(preds, sample.started, [sample]);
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
        { complexity, risk, pacingMargin: 0.5, settings: data.settings },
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
