// What a ranking takes from the ledger beside assets.yaml: its model cooldowns and, for the
// implementer, the calibration of the precedence order. Whatever else Python takes from it defers.

import { repoAliases } from "../commands/landing/identity.ts";
import { preferenceNumber } from "../core/entry.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import {
  calibrateRanking,
  calibrationSettings,
  capacityOverlay,
  HANDBACK_OUTCOMES,
  rankingFit,
  selectCapabilityAdvisory,
  type Calibrated,
  type Candidate,
  type Row as LedgerRow,
} from "../outcomes/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import * as models from "../reviewer-selection/entry.ts";
import { deferNow } from "./types.ts";

export { markHandbacks } from "./handbacks.ts";

const ROLES = ["reviewer", "orchestrator", "unknown"];
/** `select.measured_cost.min_items`: a rung needs this many finished items to be measured. */
const MEASURED_ITEMS = 5;
/** The events `orch_capabilities` replays. */
const CAPABILITY_EVENTS: readonly unknown[] = ["dispatch-check", "failure", "friction"];
// Python's `fromisoformat` also reads week dates and other spellings, which order rows apart.
const PLAIN_TS = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?(?:Z|[+-][0-9]{2}:[0-9]{2})?\Z`,
);

export const cooled = (
  assets: YamlMap,
  rows: readonly LedgerRow[],
  match: models.Resolve,
  now: models.Now,
): YamlMap => (rows.length === 0 ? assets : capacityOverlay(assets, rows, match, now));

/** The assets file with the cooldowns laid over it, as Python digests it. The overlay reads no alias. */
export function overlaid(
  file: YamlMap,
  host: { assets: YamlMap; rows: readonly LedgerRow[]; resolve: models.Resolve; now: models.Now },
): YamlMap {
  const given = file.get("providers") as YamlValue[];
  const bare: YamlValue[] = given.map((pool) => new Map(pool as YamlMap));
  for (const pool of bare) (pool as YamlMap).delete("aliases");
  const { rows } = models.viewed(host.assets, host.rows);
  const view = cooled(new Map(file).set("providers", bare), rows, host.resolve, host.now);
  for (const [at, pool] of (view.get("providers") as YamlValue[]).entries()) {
    const aliases = (given[at] as YamlMap).get("aliases");
    if (aliases !== undefined) (pool as YamlMap).set("aliases", aliases);
  }
  return view;
}

export type Evidence = {
  rows: readonly LedgerRow[];
  assets: YamlMap;
  catalog: models.Catalog;
  resolve: models.Resolve;
  now: number;
  complexity: string;
  risk: string;
};

/** The implementer order after `rank_candidates` read the ledger, and the lines it adds. */
export function calibrated<T extends Candidate>(
  ranked: readonly T[],
  evidence: Evidence,
  measured?: readonly T[],
  handbacksChecked = false,
): Calibrated<T> {
  const { rows, assets, catalog } = evidence;
  const implemented = rows.filter(
    (row) =>
      row.event === "complete" && (typeof row.role !== "string" || !ROLES.includes(row.role)),
  );
  if (
    !measured &&
    !handbacksChecked &&
    implemented.some((row) => HANDBACK_OUTCOMES.includes(row.outcome))
  )
    deferNow("early handbacks may demote a rung");
  const settings = calibrationSettings(assets);
  const canonical = (raw: string | null): string | null => {
    if (raw === null) return null;
    const id = evidence.resolve(raw, true, true)[0]?.get("id");
    return typeof id === "string" ? id : models.norm(raw) || null;
  };
  const fit = rankingFit(rows, catalog, settings, {
    aliases: repoAliases(assets),
    canonical,
    now: evidence.now * 1000,
    continuationHours: 24,
  });
  const { complexity, risk } = evidence;
  const context = {
    complexity,
    risk,
    settings,
    pacingMargin: preferenceNumber(assets, "select.tie_margin", 0.5),
  };
  const result = calibrateRanking(ranked, fit, context, false, measured);
  // Python orders by measured cost wherever calibration does not set the order.
  if (!measured && !result.applied && implemented.length >= MEASURED_ITEMS)
    deferNow("measured cost needs Python");
  return result;
}

export function capabilityLine(
  evidence: Evidence,
  providers: string[],
  winnerProvider: string,
  harness: string,
): string | undefined {
  if (harness === "") return undefined;
  for (const row of evidence.rows)
    if (
      CAPABILITY_EVENTS.includes(row.event) &&
      typeof row.ts === "string" &&
      !PLAIN_TS.test(row.ts)
    )
      deferNow("capability evidence timestamp needs Python");
  return selectCapabilityAdvisory(evidence.rows, {
    harness,
    providers,
    winnerProvider,
    asOf: { ms: evidence.now },
  });
}
