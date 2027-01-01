// The host settings a reviewer ranking reads only in their plain form: the harness view of the pools
// (`orch_harness.py`) with global provider aliases, and the default preferences.
import { dirname, join } from "node:path";

import { PyFloat, type PyObject } from "../commands/landing/forge/py-json.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import type { Row } from "../outcomes/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { readRegularFile, existsSync } from "../regular-file.ts";
import { Defer, viewed as providerView, type View } from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import { emergencyGrants } from "./reviewer-grants.ts";
export { authorProvider } from "./reviewer-grants.ts";
import { deferNow } from "./types.ts";

export type { View };

export function viewed(assets: YamlMap, rows: readonly Row[]): View {
  try {
    return providerView(assets, rows);
  } catch (error) {
    if (error instanceof Defer) return deferNow(error.message);
    throw error;
  }
}

/**
 * Whether either catalog writes this whole number as a decimal (`57.0`). The YAML read here forgets
 * it, and Python keeps it on a receipt.
 */
export function writtenAsDecimal(value: number, plansDir: string): boolean {
  const literal = pythonRegex(String.raw`(?<![0-9.])${value}\.0+(?![0-9])`);
  const files = [skillFile("catalog.yaml"), join(dirname(plansDir), "catalog.local.yaml")];
  return files.some((file) => existsSync(file) && literal.test(readRegularFile(file, "utf8")));
}

function requireRankingPreferences(assets: YamlMap, handbacks: boolean): void {
  for (const name of ["quota", "select"]) {
    const value = preference(assets, name);
    const allowed =
      name === "quota"
        ? ["pacing", "reading_max_age_minutes", "high_risk_reserve_percent"]
        : ["pace_aware", "pace_margin_pct", "tie_margin"];
    if (handbacks && name === "select")
      allowed.push("early_handback_limit", "early_handback_window_hours", "count_design_blocks");
    if (
      value !== undefined &&
      (!(value instanceof Map) || [...value.keys()].some((key) => !allowed.includes(key)))
    )
      deferNow(`a ${name} preference`);
  }
}

function requireUncapped(assets: YamlMap): void {
  const pools = assets.get("providers");
  for (const pool of Array.isArray(pools) ? pools : [])
    if (pool instanceof Map && pool.has("max_concurrent")) deferNow("instance caps");
}

/** The configuration Python reads here: supported ranking preferences and the emergency approvals of this call. */
export function requireDefaults(
  assets: YamlMap,
  catalog: Parameters<typeof emergencyGrants>[1],
  call: Parameters<typeof emergencyGrants>[2],
  untracked = false,
  handbacks = false,
  selectFastTiers = false,
  capsCounted = false,
): ReturnType<typeof emergencyGrants> {
  requireRankingPreferences(assets, handbacks);
  if (!untracked) {
    const selection = preference(assets, "selection");
    const ttlOnly =
      selection instanceof Map && selection.size === 1 && selection.has("receipt_ttl_hours");
    if (selection !== undefined && !ttlOnly) deferNow("a selection preference");
    if (preference(assets, "below_tier") !== undefined) deferNow("a below_tier preference");
  }
  if (
    preference(assets, "quota.pacing") === "on" &&
    preference(assets, "selection.total_max_points") !== undefined
  )
    deferNow("a selection preference");
  if (!capsCounted) requireUncapped(assets);
  if (!selectFastTiers) {
    const fast = preference(assets, "approved_fast") ?? [];
    if (!Array.isArray(fast)) deferNow("unreadable approvals");
    if (fast.some((entry) => entry instanceof Map && (entry.has("until") || entry.has("when"))))
      deferNow("a pending grant");
  }
  return emergencyGrants(assets, catalog, call);
}

/** `score_breakdown` without measurements, by rung in candidate order. */
export function scores(
  rated: readonly (readonly [string, number])[],
  plansDir: string,
): Map<string, PyObject> {
  const found = new Map<string, PyObject>();
  for (const [rung, capability] of rated) {
    if (found.has(rung)) continue;
    const whole = Number.isInteger(capability);
    if (whole && writtenAsDecimal(capability, plansDir))
      deferNow("a whole score written as a decimal");
    const written = whole ? capability : new PyFloat(capability);
    found.set(rung, new Map([["capability", written]]));
  }
  return found;
}

/**
 * Whether spare capacity on this pool counts (`surplus`). A tier `_service_tier` could grant, with
 * its advisories, defers. A metered pool is skipped before this.
 */
export function spendsSpare(assets: YamlMap, pool: YamlMap): boolean {
  const tier = pool.get("service_tier");
  const approved = preference(assets, "approved_fast") ?? [];
  const granted = !Array.isArray(approved) || approved.length > 0;
  if (tier === "fast" || (tier === "fast-when-approved" && granted))
    deferNow("a fast service tier");
  return tier !== "fast-when-approved" && tier !== "ultrafast";
}

export function requireImplementerDefaults(given: YamlMap): void {
  if (
    preference(given, "implementer_family") !== undefined ||
    preference(given, "history") !== undefined
  )
    deferNow("configured implementer history");
}
