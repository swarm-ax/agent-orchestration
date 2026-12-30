// Effort availability for a catalog model (orch_dispatch_candidates.py): `_rated_efforts`,
// `best_effort`, `top_effort` and `_instance_blocked`, over the efforts a pool offers.
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import type { CatalogModel } from "./catalog.ts";
import { truthy } from "./catalog.ts";
import { effortsEntry } from "./policy.ts";
import type { Resolve } from "./resolve.ts";
import { casefold, invalidSelection } from "./text.ts";

const EFFORT_ORDER = new Map([
  ["none", 0],
  ["low", 1],
  ["medium", 2],
  ["high", 3],
  ["xhigh", 4],
  ["max", 5],
  ["ultra", 6],
]);

export function numericFloor(value: YamlValue | undefined, tier = "reviewer"): number {
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "number") return value;
  return invalidSelection(
    `the ${tier} tier floor is not a number`,
    tier === "reviewer"
      ? "set numeric preferences.tier_floors"
      : `set preferences.tier_floors.${tier} to a number`,
  );
}

/** Both tier and effort selection count only numeric scores. */
export function modelScores(model: CatalogModel): YamlMap {
  const raw = model.get("scores");
  if (!truthy(raw)) return new Map();
  return raw instanceof Map
    ? raw
    : invalidSelection("scores is not a mapping", "map effort names to scores in the catalog");
}

/** `_rated_efforts(m, emerg)`: the numeric scores of efforts the pool does not hold back. */
function ratedScores(model: CatalogModel, blocked: ReadonlySet<string | null>): number[] {
  const scores: number[] = [];
  modelScores(model).forEach((value, effort) => {
    if (typeof value === "number" && !blocked.has(effort)) scores.push(value);
  });
  return scores;
}

/**
 * Whether `best_effort(m, floor, emerg)` (or `top_effort` at floor 0) finds an effort. Which effort
 * it picks does not change which models are usable: the first rated effort that reaches the floor
 * always exists when any does, and the knee step down never applies because every earlier effort
 * fell short of the floor.
 */
export function hasEffort(
  model: CatalogModel,
  floor: YamlValue,
  blocked: ReadonlySet<string | null>,
): boolean {
  const scores = ratedScores(model, blocked);
  return floor === 0 ? scores.length > 0 : scores.some((score) => score >= numericFloor(floor));
}

/** The efforts a pool offers for the model: `undefined` means no override, `null` an unreadable one. */
function offered(
  pool: YamlMap,
  mid: string,
  model: CatalogModel,
  resolve: Resolve,
): YamlValue | undefined | null {
  if (pool.has("model_efforts")) {
    if (!(pool.get("model_efforts") instanceof Map)) return null;
    const entry = effortsEntry(pool, mid, model, resolve);
    if (entry !== undefined) return entry.offered ?? null;
  }
  return pool.has("efforts") ? (pool.get("efforts") ?? null) : undefined;
}

/** `_instance_blocked(pool, emerg, ...)`: the efforts the pool does not offer, plus the emergency ones. */
export function instanceBlocked(
  pool: YamlMap,
  emergency: ReadonlySet<string | null>,
  mid: string,
  model: CatalogModel,
  resolve: Resolve,
): Set<string | null> {
  const efforts = offered(pool, mid, model, resolve);
  if (efforts === undefined) return new Set(emergency);
  const allowed = new Set<string>();
  let readable = true;
  if (Array.isArray(efforts))
    for (const effort of efforts) {
      const folded = typeof effort === "string" ? casefold(effort) : undefined;
      if (folded === undefined || !EFFORT_ORDER.has(folded)) readable = false;
      else allowed.add(folded);
    }
  const blocked = new Set<string | null>(emergency);
  for (const effort of EFFORT_ORDER.keys())
    if (!readable || !allowed.has(effort)) blocked.add(effort);
  return blocked;
}
