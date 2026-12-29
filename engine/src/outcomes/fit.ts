import { refuseInput } from "../commands/shared/result.ts";
import { strip } from "../core/yaml.ts";
// `Dataset.fit`, `Fit` and `Counts` of orch_calibration.py: how often a rung's work passes review,
// measured against its tier and shrunk towards it.
import { catalogModels } from "../reviewer-selection/catalog.ts";
import type { Catalog, CatalogModel } from "../reviewer-selection/catalog.ts";
import { CLEAN, epochOf, SEVERE } from "./samples.ts";
import type { Dataset, Sample } from "./samples.ts";
import type { Settings } from "./settings.ts";

const BASELINE_WEIGHT = 5;
export const VERSION_WEIGHT = 0.3;

/** Clean rate, severe rate and mean rounds; or the residuals of the three. */
export type Rates = readonly [clean: number, severe: number, rounds: number];
export type Stratum = readonly [complexity: string | null, risk: string | null];

export type Estimate = {
  n: number;
  weight: number;
  raw: Rates;
  rates: Rates;
  baseline: Rates;
  secondary: readonly [rounds: number, severe: number];
  lineageFrom: string | null;
  score: number;
};

export const quality = (rates: Rates): number => 0.5 * (1 + rates[0] - rates[1]);

class Counts {
  weight = 0;
  clean = 0;
  severe = 0;
  roundWeight = 0;
  rounds = 0;
  n = 0;
  escalated = 0;

  add(sample: Sample, base: number): void {
    const weight = base * sample.weightFactor;
    const soft = sample.softValue;
    const clean =
      soft === null
        ? weight * Number(sample.state === CLEAN)
        : weight * Math.max(0, Math.min(1, 2 * (soft - 0.5)));
    this.weight += weight;
    this.clean += clean;
    // Only a fixed attempt carries a soft value, so it adds nothing here.
    this.severe += weight * Number(sample.state === SEVERE);
    if (sample.rounds !== null) {
      this.roundWeight += weight;
      this.rounds += weight * sample.rounds;
    }
    this.n += 1;
    this.escalated += Number(sample.escalated);
  }

  /** Ages every decaying sum; the number of samples stays. */
  decay(factor: number): void {
    this.weight *= factor;
    this.clean *= factor;
    this.severe *= factor;
    this.roundWeight *= factor;
    this.rounds *= factor;
  }

  rates(prior: Rates, weight = 0): Rates {
    const denominator = this.weight + weight;
    const rounded = this.roundWeight + weight;
    const [clean, severe, rounds] = prior;
    return [
      denominator !== 0 ? (this.clean + weight * clean) / denominator : clean,
      denominator !== 0 ? (this.severe + weight * severe) / denominator : severe,
      rounded !== 0 ? (this.rounds + weight * rounds) / rounded : rounds,
    ];
  }
}

type Cell = { stratum: Stratum; counts: Counts };
type Cells = Map<string, Cell>;

function cellOf(cells: Cells, stratum: Stratum): Counts {
  const key = JSON.stringify(stratum);
  const cell = cells.get(key) ?? { stratum, counts: new Counts() };
  cells.set(key, cell);
  return cell.counts;
}

/** Each count's distance from its tier's baseline, and the weight behind it. */
type Residual = { sum: [number, number, number]; weight: [number, number, number] };

const residual = (): Residual => ({ sum: [0, 0, 0], weight: [0, 0, 0] });

function addResidual(into: Residual, counts: Counts, anchor: Rates, scale: number): void {
  const [clean, severe, rounds] = anchor;
  const [sumClean, sumSevere, sumRounds] = into.sum;
  const [weightClean, weightSevere, weightRounds] = into.weight;
  into.sum = [
    sumClean + (counts.clean - counts.weight * clean) * scale,
    sumSevere + (counts.severe - counts.weight * severe) * scale,
    sumRounds + (counts.rounds - counts.roundWeight * rounds) * scale,
  ];
  into.weight = [
    weightClean + counts.weight * scale,
    weightSevere + counts.weight * scale,
    weightRounds + counts.roundWeight * scale,
  ];
}

/** `_probability_rates`: the estimate brought back into the three-state simplex. */
function probabilities(clean: number, severe: number, rounds: number): Rates {
  const difference = Math.min(1, Math.max(-1, clean - severe));
  const mass = Math.min(1, Math.max(Math.abs(difference), clean + severe));
  return [(mass + difference) / 2, (mass - difference) / 2, Math.max(0, rounds)];
}

/** Python's `round` of a float: halves go to the even neighbour. */
export function roundHalfEven(value: number): number {
  const low = Math.floor(value);
  const rest = value - low;
  return rest > 0.5 || (rest === 0.5 && low % 2 !== 0) ? low + 1 : low;
}

type ModelId = string | number | null;

export function modelsById(catalog: Catalog): Map<ModelId, CatalogModel> {
  const models = new Map<ModelId, CatalogModel>();
  for (const model of catalogModels(catalog)) {
    const id = model.get("id");
    if (id === undefined || (id !== null && typeof id === "object"))
      return refuseInput("invalid model ID", "give every model in the catalog a text id and rerun");
    models.set(typeof id === "boolean" ? Number(id) : id, model);
  }
  return models;
}

const unsure = (model: CatalogModel | undefined): boolean =>
  model?.get("confidence") === "low" || model?.get("rating") === "estimated";

export type Fit = {
  /** Samples discounted for predating a model change, by pool and model. */
  discounts: ReadonlyMap<string, number>;
  /** False when too few samples name their effort and tier. */
  covered: boolean;
  estimate: (model: string, effort: string, stratum: Stratum) => Estimate;
};

export const discountKey = (provider: string | null, model: string | null): string =>
  JSON.stringify([provider, model]);

export const severe = (sample: Sample): Sample =>
  Object.assign({}, sample, { state: SEVERE, weightFactor: 1, softValue: null });

export class Evidence {
  readonly discounts = new Map<string, number>();
  private readonly total = new Counts();
  private readonly strata: Cells = new Map();
  readonly rungs = new Map<string, Cells>();
  private readonly models: Map<ModelId, CatalogModel>;
  private readonly settings: Settings;
  readonly coverage = { complexity: 0, risk: 0, effort: 0, quality: 0 };
  scale = 1;
  totalItems = 0;
  knownItems = 0;

  constructor(catalog: Catalog, settings: Settings) {
    this.models = modelsById(catalog);
    this.settings = settings;
  }

  get covered(): boolean {
    return this.totalItems === 0 || this.knownItems / this.totalItems >= this.settings.coverage;
  }

  decay(factor: number): void {
    const cells = [this.strata, ...this.rungs.values()].flatMap((map) => [...map.values()]);
    for (const counts of [this.total, ...cells.map((cell) => cell.counts)]) counts.decay(factor);
  }

  add(sample: Sample, now: number, boundary: number | undefined, ref = now): void {
    const { provider, model, effort, complexity, risk } = sample;
    this.totalItems += 1;
    this.coverage.complexity += Number(Boolean(complexity));
    this.coverage.risk += Number(Boolean(risk));
    this.coverage.effort += Number(Boolean(effort));
    this.coverage.quality += Number(sample.state !== null);
    const known = Boolean(effort) && Boolean(complexity) && Boolean(risk);
    this.knownItems += Number(known);
    if (!known || model === null || model === "" || sample.state === null) return;
    const age = (ref - sample.observed) / 1_000_000 / 86_400;
    let weight = 2 ** (-age / this.settings.halfLife);
    const versionAt = sample.versionAt ?? sample.started;
    const epoch = epochOf(this.models.get(model)?.get("prior_epoch"));
    if ([boundary, epoch].some((at) => at !== undefined && versionAt < at && at <= now)) {
      const key = discountKey(provider, model);
      this.discounts.set(key, (this.discounts.get(key) ?? 0) + 1);
      weight *= VERSION_WEIGHT;
    }
    const stratum: Stratum = [complexity, risk];
    this.total.add(sample, weight);
    cellOf(this.strata, stratum).add(sample, weight);
    const rung = JSON.stringify([model, effort]);
    const cells = this.rungs.get(rung) ?? new Map<string, Cell>();
    this.rungs.set(rung, cells);
    cellOf(cells, stratum).add(sample, weight);
  }

  replace(old: Sample, oldWeight: number, sample: Sample, weight: number, discount: boolean): void {
    const { model, effort, complexity, risk } = sample;
    if (old.state === null && sample.state !== null) this.coverage.quality++;
    if (![model, effort, complexity, risk].every(Boolean) || sample.state === null) return;
    const stratum: Stratum = [complexity, risk];
    const rung = JSON.stringify([model, effort]);
    const cells = this.rungs.get(rung) ?? new Map<string, Cell>();
    this.rungs.set(rung, cells);
    const targets = [this.total, cellOf(this.strata, stratum), cellOf(cells, stratum)];
    if (discount) {
      const key = discountKey(sample.provider, model);
      this.discounts.set(key, (this.discounts.get(key) ?? 0) + 1);
    }
    if (old.state === null) {
      for (const counts of targets) counts.add(sample, weight);
      return;
    }
    const before = new Counts(),
      after = new Counts();
    before.add(old, oldWeight);
    after.add(sample, weight);
    for (const counts of targets) {
      for (const field of ["weight", "clean", "severe", "roundWeight", "rounds"] as const)
        counts[field] = Math.max(0, counts[field] - before[field] + after[field]);
    }
  }

  private baseline(stratum: Stratum): Rates {
    const counts = this.strata.get(JSON.stringify(stratum))?.counts ?? new Counts();
    return counts.rates(this.total.rates([0, 0, 0]), BASELINE_WEIGHT / this.scale);
  }

  private priorWeight(model: CatalogModel | undefined): number {
    const k = this.settings.prior;
    return unsure(model) ? Math.max(1, k / 2) : k;
  }

  /** `_lineage_prior`: what the model this one replaces did beyond its tier. */
  private lineage(model: string, effort: string, stratum: Stratum): [Rates, string | null] {
    const none: [Rates, string | null] = [[0, 0, 0], null];
    const before = this.models.get(model)?.get("replaces");
    if (typeof before !== "string" || strip(before) === "" || before === model) return none;
    if (!this.models.has(before)) return none;
    const old = residual();
    for (const { stratum: cell, counts } of this.rungs
      .get(JSON.stringify([before, effort]))
      ?.values() ?? [])
      if (cell[0] === stratum[0]) addResidual(old, counts, this.baseline(cell), this.scale);
    if (!old.weight.some((weight) => weight !== 0)) return none;
    const k = this.priorWeight(this.models.get(before));
    const shrunk = (at: 0 | 1 | 2): number => VERSION_WEIGHT * (old.sum[at] / (k + old.weight[at]));
    return [[shrunk(0), shrunk(1), shrunk(2)], before];
  }

  estimate(model: string, effort: string, stratum: Stratum): Estimate {
    const baseline = this.baseline(stratum);
    const cells = this.rungs.get(JSON.stringify([model, effort]));
    const k = this.priorWeight(this.models.get(model));
    const [prior, lineageFrom] = this.lineage(model, effort, stratum);
    const other = residual();
    const same = residual();
    const local = new Counts();
    for (const { stratum: cell, counts } of cells?.values() ?? []) {
      const level = cell[0] === stratum[0];
      addResidual(level ? same : other, counts, this.baseline(cell), this.scale);
      if (!level) continue;
      local.n += counts.n;
      local.weight += counts.weight;
      local.clean += counts.clean;
      local.severe += counts.severe;
    }
    local.decay(this.scale);
    const shifted = (at: 0 | 1 | 2): number =>
      baseline[at] +
      (same.sum[at] + k * ((other.sum[at] + k * prior[at]) / (k + other.weight[at]))) /
        (k + same.weight[at]);
    const rates =
      cells !== undefined || lineageFrom !== null
        ? probabilities(shifted(0), shifted(1), shifted(2))
        : baseline;
    const secondary = local.weight >= this.settings.minItems ? rates : baseline;
    return {
      n: local.n,
      weight: local.weight,
      raw: local.rates(baseline),
      rates,
      baseline,
      secondary: [roundHalfEven(secondary[2] / 0.05), roundHalfEven(secondary[1] / 0.02)],
      lineageFrom,
      score: quality(rates),
    };
  }
}

/**
 * `Dataset.fit(now)`: what was known at `now`, the reverted work counted as severe.
 * `factor` then ages the sums, for a fit read later than `now`.
 */
export function calibrationFit(
  dataset: Dataset,
  catalog: Catalog,
  settings: Settings,
  now: number,
  factor = 1,
): Evidence {
  const boundaries = new Map<string, number>();
  for (const [stamp, provider, model] of dataset.snapshots)
    if (stamp <= now) boundaries.set(discountKey(provider, model), stamp);
  const evidence = new Evidence(catalog, settings);
  for (const [sample, reverted] of dataset.samples) {
    if (sample.observed > now) continue;
    const taken = reverted !== null && reverted <= now;
    const seen = taken ? severe(sample) : sample;
    evidence.add(seen, now, boundaries.get(discountKey(sample.provider, sample.model)));
  }
  evidence.decay(factor);
  return evidence;
}
