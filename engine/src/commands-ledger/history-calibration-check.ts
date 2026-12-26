import { entryRole, parsePme } from "../commands/review/ledger-fields.ts";
import {
  calibrateRanking,
  quality,
  type Candidate,
  type Dataset,
  type Fit,
  type Row,
  type Sample,
} from "../outcomes/entry.ts";
import { Evidence, modelsById } from "../outcomes/fit.ts";
import { append } from "../supervision/text.ts";
import { type calibrationInputs } from "./history-calibration-inputs.ts";
import { compareStamp } from "./history-compare-evidence.ts";
import { deferNow, handled, type LedgerCommandResult } from "./types.ts";

type Inputs = ReturnType<typeof calibrationInputs>;
type Offer = Candidate & { rung: string };
type Receipt = { offers: Offer[]; complexity: string; risk: string };
const DAY = 86_400_000_000;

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
  raw: unknown,
  scores: Row,
  data: Inputs,
  models: ReturnType<typeof modelsById>,
): Offer | undefined {
  if (typeof raw !== "string") return undefined;
  const parsed = parsePme(raw);
  if (parsed === undefined) return undefined;
  const [provider, spelling, effort] = parsed;
  const id = data.canonical(spelling);
  const model = id === null ? undefined : models.get(id);
  if (model === undefined || id === null) return undefined;
  const detail = mapping(mapping(scores[raw]).calibration_replay);
  const { hard, tail, pacing, emergency } = detail;
  const surplus = typeof pacing === "number" ? pacing : mapping(pacing)["\0float"];
  if (
    [...(Array.isArray(hard) ? hard : []), tail].some(
      (value) => typeof value === "number" && !Number.isSafeInteger(value),
    )
  )
    deferNow("large replay integer needs Python");
  if (
    !Array.isArray(hard) ||
    hard.length !== 6 ||
    !hard.every((value) => typeof value === "number") ||
    (hard[0] !== 0 && hard[0] !== 1) ||
    typeof tail !== "number" ||
    tail < 0 ||
    typeof emergency !== "boolean" ||
    typeof surplus !== "number" ||
    !(surplus >= 0 && surplus <= 2.5)
  )
    return undefined;
  return {
    rung: raw,
    key: [...(hard as number[]).slice(1), -surplus, tail],
    demoted: hard[0] as number,
    emergency,
    provider,
    id,
    pair: `${provider}:${id}`,
    pool: provider,
    effort,
    surplus: model.get("cost") === "emergency" ? 0 : surplus,
  };
}

function receipts(data: Inputs, rows: Row[], now: number) {
  const byStamp = new Map<number, Receipt[]>();
  const models = modelsById(data.catalog);
  let skipped = 0;
  for (const row of rows) {
    if (row.event !== "select-receipt" || entryRole(row) !== "implementer") continue;
    const stamp = compareStamp(row.ts);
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
    if (Array.isArray(candidates) && candidates.length > 64) deferNow("large receipt needs Python");
    const offers = Array.isArray(candidates)
      ? candidates.map((raw) => offer(raw, scores, data, models))
      : [];
    if (
      offers.length < 2 ||
      offers[0]?.rung !== row.rung ||
      offers.some((candidate) => candidate === undefined)
    )
      skipped++;
    else append(byStamp, stamp, [{ offers: offers as Offer[], complexity, risk }]);
  }
  return { byStamp, skipped };
}

function inverted(a: Offer, b: Offer): boolean {
  if (a.demoted !== b.demoted) return (a.demoted ?? 0) > (b.demoted ?? 0);
  const at = a.key.slice(0, 5).findIndex((value, i) => value !== b.key[i]);
  return at >= 0 && (a.key[at] ?? 0) > (b.key[at] ?? 0);
}

function replay(fit: Fit, { offers, complexity, risk }: Receipt, { settings }: Inputs) {
  const { rows } = calibrateRanking(offers, fit, {
    complexity,
    risk,
    pacingMargin: 0.5,
    settings: { ...settings, mode: "on" },
  });
  return {
    flip: Number(rows[0]?.rung !== offers[0]?.rung),
    violations: Number(
      rows.some((row, index) => index > 0 && inverted(rows[index - 1] as Offer, row)),
    ),
  };
}

const logLoss = (actual: number, raw: number): number => {
  const distance = Math.min(raw, 1 - raw);
  if (distance > 1e-12 && distance < 1e-4) deferNow("log-loss near an endpoint needs Python");
  const p = Math.min(1 - 1e-9, Math.max(1e-9, raw));
  return -actual * Math.log(p) - (1 - actual) * Math.log(1 - p);
};

function strictFolds(data: Inputs, dataset: Dataset) {
  if (
    dataset.snapshots.length > 0 ||
    [...modelsById(data.catalog).values()].some((model) => model.has("prior_epoch"))
  )
    deferNow("walk-forward snapshots or epochs need Python");
  const samples = dataset.samples.toSorted(([a], [b]) => a.observed - b.observed);
  const evidence = new Evidence(data.catalog, data.settings);
  let ref: number | undefined;
  let pos = 0;
  return (stamp: number): Fit => {
    ref ??= stamp;
    const elapsed = (stamp - ref) / DAY / data.settings.halfLife;
    if (elapsed > 256) deferNow("walk-forward reanchor needs Python");
    while (pos < samples.length) {
      const sample = samples[pos]?.[0];
      if (sample === undefined || sample.observed >= stamp) break;
      evidence.add(sample, stamp, undefined, ref);
      pos++;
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
    if (sample.model && sample.effort && sample.complexity && sample.risk && sample.state !== null)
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
    for (const receipt of byStamp.get(stamp) ?? []) {
      const result = replay(fit, receipt, data);
      flips += result.flip;
      violations += result.violations;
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
  if (violations)
    return handled(1, [
      ...lines,
      "action: inspect calibration ledger evidence before enabling calibration",
    ]);
  const eligible = n >= 30 && rungs.size >= 2 && covered && rate > 0 && rate <= 0.4;
  const brierGain = baseBrier / total - brier / total;
  const lossGain = baseLoss / total - loss / total;
  if (eligible && (Math.abs(brierGain - 0.005) < 1e-8 || Math.abs(lossGain) < 1e-8))
    deferNow("calibration evidence gate boundary needs Python");
  const ready = eligible && brierGain >= 0.005 && lossGain > 0;
  return handled(0, [
    ...lines,
    `ok: calibration walk-forward check; evidence gates ${ready ? "passed" : "pending"}`,
  ]);
}
