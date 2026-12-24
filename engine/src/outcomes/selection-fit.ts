// The fit select ranks with: `selection_fit` of orch_calibration_cache.py, without its cache file,
// behind the ledger gates of `_calibration_fit` in orch_ranking.py.
import { catalogModels } from "../reviewer-selection/catalog.ts";
import type { Catalog } from "../reviewer-selection/catalog.ts";
import { calibrationFit, modelsById } from "./fit.ts";
import type { Fit } from "./fit.ts";
import type { JoinOptions } from "./join.ts";
import { outcomeRow, stampOf, type Row } from "./rows.ts";
import { calibrationDataset, epochOf } from "./samples.ts";
import type { Settings } from "./settings.ts";

const REVIEWED: readonly unknown[] = ["clean", "findings"];
const UNFINISHED: readonly unknown[] = ["failed", "stall", "incomplete", "rework"];
const ADVERSE: readonly unknown[] = ["escalate", "revert", "stalled-tick", "friction"];

/** `_has_calibration_signals`: some ranked row says how work turned out. */
export function calibrationSignals(ledger: readonly Row[]): boolean {
  return ledger.some((raw) => {
    const row = outcomeRow(raw);
    if (row === undefined) return false;
    return (
      (row.event === "review-round" && REVIEWED.includes(row.result)) ||
      (row.event === "complete" && UNFINISHED.includes(row.outcome)) ||
      ADVERSE.includes(row.event)
    );
  });
}

/** The newest instant of the evidence: a ranked row, or a model change in the catalog. */
function anchorOf(ledger: readonly Row[], catalog: Catalog, now: number): number {
  let row: number | undefined;
  for (const raw of ledger) {
    const kept = outcomeRow(raw);
    const stamp = kept === undefined ? undefined : stampOf(kept.ts);
    if (stamp !== undefined && (row === undefined || stamp > row)) row = stamp;
  }
  let anchor = row ?? now;
  // A later entry replaces an earlier one with its id, as in the fit.
  const models = catalogModels(catalog).length === 0 ? [] : modelsById(catalog).values();
  for (const model of models)
    anchor = Math.max(anchor, epochOf(model.get("prior_epoch")) ?? anchor);
  return anchor;
}

/**
 * Fits at the newest instant of the evidence, then ages the sums to `options.now`: the floats
 * differ from a fit at `now`. Evidence dated after `now` is not aged, and `now` hides it.
 */
export function selectionFit(
  ledger: readonly Row[],
  catalog: Catalog,
  settings: Settings,
  options: JoinOptions,
): Fit {
  const { now } = options;
  const anchor = anchorOf(ledger, catalog, now);
  const cutoff = Math.min(anchor, now);
  const age = (now - cutoff) / 1_000_000 / 86_400;
  const factor = anchor > now ? 1 : 2 ** (-age / settings.halfLife);
  // Past the anchor the ledger has no ranked row, so the join reads the same at `now`.
  const dataset = calibrationDataset(ledger, options, settings.unreviewedOkWeight);
  return calibrationFit(dataset, catalog, settings, cutoff, factor);
}

/** The implementer ranking's fit; none with calibration off or a ledger that judges no work. */
export function rankingFit(
  ledger: Iterable<Row>,
  catalog: Catalog,
  settings: Settings,
  options: JoinOptions,
): Fit | undefined {
  if (settings.mode === "off") return undefined;
  const rows = [...ledger];
  return calibrationSignals(rows) ? selectionFit(rows, catalog, settings, options) : undefined;
}
