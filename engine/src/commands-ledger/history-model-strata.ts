// The text of `history --models` for one shape of evidence: attempts that finished without a stated
// review, so Python's sequential cells stay empty (`_summary`, `_history_line` in
// orch_model_views.py, `model_lineage_lines` in orch_calibration_report.py). Anything that would
// feed a detector, an event, a capability advisory or usage telemetry defers before any output, and
// so do implementer reviews, reverts of a qualified attempt and censored wall times.
// Python's model caches are neither read nor written: a live query recomputes their result.
import { floatRepr } from "../commands/landing/forge/py-json.ts";
import { ledgerLines } from "../commands/ledger/reader.ts";
import { parseEntryLine } from "../host/ledger.ts";
import {
  calibrationDataset,
  calibrationFit,
  capabilityState,
  epochOf,
  joinAttempts,
  outcomeTime,
  quality,
  text as field,
  VERSION_WEIGHT,
  type Attempt,
  type Row,
  type Stratum,
} from "../outcomes/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { catalogModels, family } from "../reviewer-selection/entry.ts";
import { CAP, more, shown } from "../supervision/text.ts";
import { digits } from "./history-calibration-check.ts";
import {
  calibrationAssets,
  calibrationInputs,
  calibrationRows,
} from "./history-calibration-inputs.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

const EVENTS = new Set([
  "model-open",
  "model-rollback",
  "model-snapshot",
  "model-drift",
  "capability-quarantine",
  "effort-promotion",
]);
const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max", "ultra"];
const SIBLING_SCORE_MARGIN = 10;

type Fit = ReturnType<typeof calibrationFit>;
const WORD = pythonRegex(String.raw`^[!-~]+\Z`);
const RUN_KEY = pythonRegex(String.raw`^[0-9a-f]{64}\Z`);
type CatalogModel = ReturnType<typeof catalogModels>[number];
/** Wall seconds, unless the attempt has no start. */
type Measured = { seconds: number | null; recorded: boolean };

const cmp = (a: string, b: string): number => (a < b ? -1 : Number(a > b));

function name(value: unknown): string {
  return typeof value === "string" && WORD.test(value)
    ? value
    : deferNow("model spelling needs Python");
}

/** Python's `.1%`; a delta that is only rounding noise has a sign the clock decides. */
function percent(value: number, sign = false): string {
  if (Object.is(value, -0) || (value !== 0 && Math.abs(value) < 1e-9))
    deferNow("model caches need Python");
  return `${sign && value >= 0 ? "+" : ""}${digits(value * 100, 1)}%`;
}

/** Python's `:g` for a score that needs no more than its six digits. */
function score(value: number): string {
  if (Number(value.toPrecision(6)) !== value || (value !== 0 && Math.abs(value) < 1e-4))
    deferNow("model caches need Python");
  return Math.abs(value) < 1e6 ? String(value) : deferNow("model caches need Python");
}

/** `kaplan_meier_median` with nothing censored: the lower median. `measure` defers on a stall. */
function median(measured: readonly Measured[]): number | null {
  const times = measured
    .flatMap(({ seconds }) => (seconds === null ? [] : [seconds]))
    .toSorted((a, b) => a - b);
  return times[Math.ceil(times.length / 2) - 1] ?? null;
}

/** `_model_usage_metrics` without usage telemetry, by (model, effort, complexity, risk, provider). */
function measure(
  attempts: readonly Attempt[],
  models: ReadonlyMap<string, CatalogModel>,
  now: number,
): Map<string, { key: (string | null)[]; measured: Measured[] }> {
  const groups = new Map<string, { key: (string | null)[]; measured: Measured[] }>();
  for (const attempt of attempts) {
    const [provider, model, effort] = attempt.rung;
    const finish = attempt.complete?.stamp ?? outcomeTime(attempt);
    const { complexity, risk } = attempt;
    if (![model, effort, complexity, risk].every(Boolean) || finish === null) continue;
    if (typeof model !== "string") continue;
    const outcome = attempt.complete?.row.outcome;
    if (outcome === "blocked-design" || outcome === "quota") continue;
    const start = attempt.dispatch ?? attempt.start;
    const epoch = epochOf(models.get(model)?.get("prior_epoch"));
    if (epoch !== undefined && epoch <= now && (attempt.versionAt ?? start ?? finish) < epoch)
      continue;
    // Python censors a stall even when its tier leaves it out of the sequential cells.
    if (attempt.closeReason === "stall") deferNow("censored wall time needs Python");
    const key = [model, effort, complexity, risk, provider];
    const group = groups.get(JSON.stringify(key)) ?? { key, measured: [] };
    groups.set(JSON.stringify(key), group);
    group.measured.push({
      seconds: start === null ? null : Math.max(0, (finish - start) / 1_000_000),
      recorded: attempt.complete !== null,
    });
  }
  return groups;
}

function line(
  fit: Fit,
  [model, effort, complexity, risk, provider]: (string | null)[],
  measured: readonly Measured[],
): string {
  const rung = name(model);
  const level = name(effort);
  const stratum: Stratum = [complexity ?? null, risk ?? null];
  const counts = fit.rungs.get(JSON.stringify([rung, level]))?.get(JSON.stringify(stratum))?.counts;
  const estimate = fit.estimate(rung, level, stratum);
  const known = counts !== undefined && counts.n > 0;
  const baseline = quality(estimate.baseline);
  const wall = median(measured);
  const recorded = measured.filter((one) => one.recorded).length;
  const derived = measured.length - recorded;
  const pool = typeof provider === "string" && provider !== "" ? `${name(provider)}:` : "";
  const label = `${pool}${rung}@${level} ${name(complexity)}/${name(risk)}`;
  return (
    `${label} | n=0 (eff ${digits(counts?.weight ?? 0, 2)}, ${recorded} recorded, ${derived} derived) | ` +
    `q=${known ? percent(estimate.score) : "-"} Δ=${known ? percent(estimate.score - baseline, true) : "-"} | ` +
    `raw=- [0.0%, 100.0%] (clean/fixed/severe 0/0/0) → | ` +
    `wall ${wall === null ? "-" : digits(wall, 2)}s ` +
    `active -s (0/${measured.length}) tokens - USD - | advisory (n=0/15, e=1.00/10, cycles=0)`
  );
}

/** Each model's weighted residual against its tiers (`_model_residuals`). */
function residuals(fit: Fit): Map<string, { n: number; weight: number; delta: number }> {
  const stats = new Map<string, { n: number; weight: number; delta: number }>();
  const rungs = [...fit.rungs]
    .map(([key, cells]) => [JSON.parse(key) as [string, string], cells] as const)
    .toSorted(([[a, b]], [[c, d]]) => cmp(a, c) || cmp(b, d));
  for (const [[model, effort], cells] of rungs) {
    let n = 0;
    let weight = 0;
    let delta = 0;
    for (const [, { stratum, counts }] of [...cells].sort(([a], [b]) => cmp(a, b))) {
      if (!counts.weight) continue;
      const estimate = fit.estimate(model, effort, stratum);
      n += counts.n;
      weight += counts.weight;
      delta += counts.weight * (estimate.score - quality(estimate.baseline));
    }
    if (!weight) continue;
    const entry = stats.get(model) ?? { n: 0, weight: 0, delta: 0 };
    stats.set(model, { n: entry.n + n, weight: entry.weight + weight, delta: entry.delta + delta });
  }
  return stats;
}

function scores(model: CatalogModel): [string, number][] {
  const map = model.get("scores");
  if (!(map instanceof Map)) return [];
  const rank = (effort: string): number =>
    EFFORTS.includes(effort) ? EFFORTS.indexOf(effort) : 99;
  const found: [string, number][] = [];
  for (const effort of Array.from(map.keys())) {
    const value: unknown = map.get(effort);
    if (typeof value === "number") found.push([name(effort), value]);
    else if (value !== null && typeof value === "object") deferNow("model caches need Python");
  }
  return found.sort(([a], [b]) => rank(a) - rank(b) || cmp(a, b));
}

type Pair = { gap: number; effort: string; mine: number; theirs: number };

/** `_sibling_score_pair`: the closest scores, at the same effort first. */
function closest(model: CatalogModel, sibling: CatalogModel): Pair | undefined {
  const mine = scores(model);
  const theirs = scores(sibling);
  const best = (pairs: Pair[]): Pair | undefined =>
    pairs.filter((pair) => pair.gap <= SIBLING_SCORE_MARGIN).toSorted((a, b) => a.gap - b.gap)[0];
  const same = mine.flatMap(([effort, value]) => {
    const other = new Map(theirs).get(effort);
    return other === undefined
      ? []
      : [{ gap: Math.abs(value - other), effort, mine: value, theirs: other }];
  });
  return (
    best(same) ??
    best(
      mine.flatMap(([left, value]) =>
        theirs.map(([right, other]) => ({
          gap: Math.abs(value - other),
          effort: `${left}/${right}`,
          mine: value,
          theirs: other,
        })),
      ),
    )
  );
}

/** `model_lineage_lines`. */
function lineage(fit: Fit, models: ReadonlyMap<string, CatalogModel>): string[] {
  const stats = residuals(fit);
  const delta = (id: string): { text: string; n: number } | undefined => {
    const entry = stats.get(id);
    return entry && { text: percent(entry.delta / entry.weight, true), n: entry.n };
  };
  const replaced: string[] = [];
  const hints: string[] = [];
  const sorted = [...models].sort(([a], [b]) => cmp(a, b));
  for (const [id, model] of sorted) {
    const before = model.get("replaces");
    if (typeof before === "string" && before.trim() !== "") {
      const known = delta(name(before));
      const detail = known
        ? `predecessor residual ${known.text}, n=${known.n}`
        : "no predecessor outcomes yet; prior 0.0";
      replaced.push(
        `lineage: ${shown(name(id), 80)} replaces ${shown(before, 80)} (discount x${VERSION_WEIGHT.toFixed(2)}; ${detail})`,
      );
      continue;
    }
    const kind = family(model);
    if (stats.has(id) || kind === undefined) continue;
    const matches = sorted.flatMap(([other, sibling]) => {
      if (other === id || !stats.has(other) || family(sibling) !== kind) return [];
      const pair = closest(model, sibling);
      return pair ? [{ other, ...pair }] : [];
    });
    for (const match of matches.toSorted((a, b) => a.gap - b.gap || cmp(a.other, b.other))) {
      const known = delta(match.other);
      const near = shown(name(match.other), 80);
      hints.push(
        `sibling hint: ${shown(name(id), 80)} (family ${name(kind)}, ${match.effort} ${score(match.mine)}) ` +
          `near ${near} (${score(match.theirs)}, residual ${known?.text}, n=${known?.n}); ` +
          `non-binding, add replaces: ${near} only if it supersedes it`,
      );
    }
  }
  return [...replaced, ...hints];
}

/** The rows of the ledger that only Python's model view reads. */
function refuseUnported(path: string, now: number): void {
  const capability: Row[] = [];
  for (const { text } of ledgerLines(path, { stable: true })) {
    const row = parseEntryLine(text, true);
    if (row === undefined) continue;
    const event = typeof row.event === "string" ? row.event : "";
    if (EVENTS.has(event)) deferNow("model caches need Python");
    // The join reads every review that names an implementer, whatever its scope, result or attempt.
    if (event === "review-round" && field(row, "implementer") !== null)
      deferNow("review evidence needs Python");
    if (event === "usage" && typeof row.run_key === "string" && RUN_KEY.test(row.run_key))
      deferNow("model caches need Python");
    if (event === "dispatch-check" || event === "failure" || event === "friction")
      capability.push(row);
  }
  if (capabilityState(capability, { asOf: now / 1000 }).size > 0)
    deferNow("capability evidence needs Python");
}

type Group = { key: (string | null)[]; measured: Measured[] };

/** `_board_lines` in orch_model_views.py for a view with no model events and no ready strata. */
function boardSummaryLines(fit: Fit, groups: readonly Group[]): string[] {
  const movers: { label: string; delta: number }[] = [];
  for (const { key } of groups) {
    const [model, effort, complexity, risk, provider] = key;
    const rung = typeof model === "string" ? model : "";
    const level = typeof effort === "string" ? effort : "";
    const stratum: Stratum = [complexity ?? null, risk ?? null];
    const counts = fit.rungs
      .get(JSON.stringify([rung, level]))
      ?.get(JSON.stringify(stratum))?.counts;
    if (counts === undefined || counts.n <= 0) continue;
    const estimate = fit.estimate(rung, level, stratum);
    const pool = typeof provider === "string" && provider !== "" ? `${name(provider)}:` : "";
    movers.push({
      label: `${pool}${name(model)}@${name(effort)} ${name(complexity)}/${name(risk)}`,
      delta: estimate.score - quality(estimate.baseline),
    });
  }
  const sorted = movers.toSorted((a, b) => a.delta - b.delta);
  const lines: string[] = [];
  const top = sorted.at(-1);
  const bottom = sorted[0];
  if (top !== undefined) {
    lines.push(`models: top ${top.label} | Δ ${percent(top.delta, true)}`);
    if (sorted.length > 1 && bottom !== undefined)
      lines.push(`models: bottom ${bottom.label} | Δ ${percent(bottom.delta, true)}`);
  }
  lines.push(`models: ${groups.length} strata | 0 ready`);
  return lines;
}

/** Python's `_summary` JSON for a stratum whose sequential cells are empty. */
function stratumJson(
  fit: Fit,
  [model, effort, complexity, risk, provider]: (string | null)[],
  measured: readonly Measured[],
): string {
  const rung = name(model);
  const level = name(effort);
  const stratum: Stratum = [complexity ?? null, risk ?? null];
  const counts = fit.rungs.get(JSON.stringify([rung, level]))?.get(JSON.stringify(stratum))?.counts;
  const estimate = fit.estimate(rung, level, stratum);
  const known = counts !== undefined && counts.n > 0;
  const baseline = quality(estimate.baseline);
  const wall = median(measured);
  const recorded = measured.filter((one) => one.recorded).length;
  const derived = measured.length - recorded;
  const pool =
    typeof provider === "string" && provider !== "" ? JSON.stringify(name(provider)) : "null";
  const q = known ? floatRepr(estimate.score) : "null";
  const b = known ? floatRepr(baseline) : "null";
  const d = known ? floatRepr(estimate.score - baseline) : "null";
  const w = wall === null ? "null" : floatRepr(wall);
  return (
    `{"provider": ${pool}, "model": ${JSON.stringify(rung)}, "effort": ${JSON.stringify(level)}, ` +
    `"complexity": ${JSON.stringify(name(complexity))}, "risk": ${JSON.stringify(name(risk))}, ` +
    `"n": 0, "n_eff": ${counts === undefined ? "0" : floatRepr(counts.weight)}, "recorded": ${recorded}, "derived": ${derived}, ` +
    `"quality": ${q}, "baseline": ${b}, "delta": ${d}, "raw_mean": null, "raw_cs": [0.0, 1.0], ` +
    `"residual_cs": [0.0, 1.0], "clean": 0, "fixed": 0, "severe": 0, "wall_seconds_median": ${w}, ` +
    `"wall_censored": false, "active_seconds_median": null, "active_known": 0, "tokens_median": null, ` +
    `"usd_median": null, "gate": {"status": "advisory", "e_value": 1.0, "rollback_stat": 0.0, ` +
    `"cycles": 0, "n_since_rollback": 0, "min_n": 15, "open_e": 10}, "trend": "steady", "change_point": null}`
  );
}

/** The lines Python prints now, or a deferral: an empty view stays Python's. */
export function modelStrata(
  input: LedgerEnv,
  ledger: string,
  board = false,
  json = false,
  asOf?: string,
  nowUs?: number,
): string[] {
  const now = nowUs ?? Date.now() * 1000;
  const source = calibrationAssets(input);
  const data = calibrationInputs(input, source, "", "");
  refuseUnported(ledger, now);
  const { rows } = calibrationRows(ledger, source.env, now);
  const { settings, catalog, canonical, aliases } = data;
  const options = { now, canonical, aliases, continuationHours: source.continuationHours };
  const dataset = calibrationDataset(rows, options, settings.unreviewedOkWeight);
  const sequential = dataset.samples.some(([sample, reverted]) => {
    const qualified = [sample.model, sample.effort, sample.complexity, sample.risk].every(Boolean);
    const severe = reverted !== null && reverted <= now;
    // A revert makes an attempt severe whatever its own state, as `_sequential_observations` reads it.
    return (
      qualified &&
      sample.observed <= now &&
      (severe || (sample.state !== null && sample.softValue === null))
    );
  });
  if (sequential || dataset.snapshots.length > 0) deferNow("model caches need Python");
  const models = new Map(catalogModels(catalog).map((model) => [name(model.get("id")), model]));
  const groups = [...measure(joinAttempts(rows, options), models, now).values()].toSorted((a, b) =>
    [0, 1, 2, 3, 4].reduce((order, at) => order || cmp(a.key[at] ?? "", b.key[at] ?? ""), 0),
  );
  if (groups.length === 0) deferNow("model caches need Python");
  const fit = calibrationFit(dataset, catalog, settings, now);
  if (json) {
    const strata = groups.map(({ key, measured }) => stratumJson(fit, key, measured));
    const iso = new Date(now / 1000).toISOString();
    const fallback = iso.endsWith(".000Z")
      ? `${iso.slice(0, 19)}+00:00`
      : `${iso.slice(0, 23)}000+00:00`;
    return [
      `{"schema": 1, "as_of": ${JSON.stringify(asOf ?? fallback)}, ` +
        `"global_e_value": 1.0, "strata": [${strata.join(", ")}], "empty_strata": [], "events": []}`,
    ];
  }
  if (board) return boardSummaryLines(fit, groups);
  const lines = [
    ...groups.map(({ key, measured }) => line(fit, key, measured)),
    ...lineage(fit, models),
  ];
  return lines.length <= CAP ? lines : [...lines.slice(0, CAP), more(lines.length - CAP)];
}
