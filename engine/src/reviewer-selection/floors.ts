// `_author_reviewer_floor`, `reviewer_complexity` and `reviewer_floor` (orch_dispatch_reviewer.py,
// orch_selection_receipts.py): the lowest score a reviewer may have, from the task's tier or from
// the author's best rated effort. The ledger read is the caller's: it passes the rows that
// `_scope_receipts` yields for the scope, and these functions only choose among them.
import { isAscii } from "../commands/review/report-text.ts";
import { preference } from "../core/assets.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import type { Catalog } from "./catalog.ts";
import { resolveImplementer } from "./resolve.ts";
import { Defer } from "./text.ts";

const TIER = new Map<string, Map<string, string>>([
  [
    "trivial",
    new Map([
      ["low", "T1"],
      ["medium", "T1"],
      ["high", "T2"],
    ]),
  ],
  [
    "standard",
    new Map([
      ["low", "T2"],
      ["medium", "T2"],
      ["high", "T3"],
    ]),
  ],
  [
    "hard",
    new Map([
      ["low", "T3"],
      ["medium", "T3"],
      ["high", "T4"],
    ]),
  ],
  [
    "frontier",
    new Map([
      ["low", "T4"],
      ["medium", "T4"],
      ["high", "T4"],
    ]),
  ],
]);
const TIERS = ["T4", "T3", "T2", "T1"];
const FLOORS = new Map<string, YamlValue>([
  ["T1", 20],
  ["T2", 40],
  ["T3", 50],
  ["T4", 57],
]);

/** `reviewer_tier(tier, risk)`: one tier up for high risk, at most T4. */
function reviewerTier(tier: string, risk: string): string {
  return risk !== "high" ? tier : `T${Math.min(4, Number(tier.charAt(1)) + 1)}`;
}

/** `{**FLOORS, **(preferences.tier_floors or {})}` */
export function tierFloors(assets: YamlMap): Map<string, YamlValue> {
  const floors = new Map(FLOORS);
  const own = preference(assets, "tier_floors");
  if (own === undefined || own === null || own === false || own === 0 || own === "") return floors;
  if (!(own instanceof Map)) throw new Defer("reviewer selection: tier_floors is not a mapping");
  for (const [tier, value] of Array.from(own)) floors.set(tier, value);
  return floors;
}

function floorNumber(floors: Map<string, YamlValue>, tier: string): number {
  const value = floors.get(tier);
  if (typeof value === "number") return value;
  throw new Defer("reviewer selection: a tier floor is not a number");
}

/** `_emergency_efforts(catalog)`: a set built from a list, a mapping's keys, or a string's characters. */
export function emergencyEfforts(catalog: Catalog): Set<string | null> {
  const value = catalog.has("emergency_efforts")
    ? catalog.get("emergency_efforts")
    : ["max", "ultra"];
  const out = new Set<string | null>();
  if (value instanceof Map) for (const key of value.keys()) out.add(key);
  else if (Array.isArray(value))
    for (const item of value) {
      if (item !== null && typeof item !== "string")
        throw new Defer("reviewer selection: emergency_efforts has a scalar to compare");
      out.add(item);
    }
  else if (typeof value === "string") for (const char of value) out.add(char);
  else throw new Defer("reviewer selection: emergency_efforts is not a list");
  return out;
}

function authorTier(
  catalog: Catalog,
  author: unknown,
  floors: Map<string, YamlValue>,
): string | undefined {
  const name: unknown = author instanceof Map ? (author as YamlMap).get("model") : author;
  if (typeof name !== "string") return undefined;
  const model = resolveImplementer(catalog, name);
  if (model === undefined) return undefined;
  const raw = model.get("scores");
  const scores: YamlValue =
    raw === undefined || raw === null || raw === false || raw === 0 || raw === "" ? new Map() : raw;
  if (!(scores instanceof Map)) throw new Defer("reviewer selection: scores is not a mapping");
  const emergency = emergencyEfforts(catalog);
  const rated: number[] = [];
  const all: number[] = [];
  for (const [effort, value] of Array.from(scores)) {
    if (typeof value === "string" && !isAscii(value))
      throw new Defer("reviewer selection: a score has non-ASCII text Python may read as a number");
    if (typeof value !== "number") continue;
    all.push(value);
    if (!emergency.has(effort)) rated.push(value);
  }
  const pool = rated.length > 0 ? rated : all;
  if (pool.length === 0) return undefined;
  const score = Math.max(...pool);
  for (const tier of TIERS) if (score >= floorNumber(floors, tier)) return tier;
  return "T1";
}

/**
 * `_author_reviewer_floor(catalog, assets, author, risk=, complexity=)`: the floor of the reviewer
 * tier for the task, else for the author's best rated non-emergency effort, else 0.
 */
export function authorFloor(
  catalog: Catalog,
  assets: YamlMap,
  author: unknown,
  risk: string,
  complexity: unknown,
): number {
  if (Array.isArray(complexity) || complexity instanceof Map)
    throw new Defer("reviewer selection: complexity is not hashable");
  const floors = tierFloors(assets);
  const row = typeof complexity === "string" ? TIER.get(complexity) : undefined;
  const task = row?.get(risk);
  if (task !== undefined) return floorNumber(floors, reviewerTier(task, risk));
  const tier = authorTier(catalog, author, floors);
  return tier === undefined ? 0 : floorNumber(floors, reviewerTier(tier, risk));
}

const present = (value: YamlValue | undefined): boolean => value !== undefined && value !== null;

/** `reviewer_complexity`: the recorded complexity of the reviewer row for the range, else the general one. */
export function reviewerComplexity(
  rows: readonly YamlMap[],
  base?: string,
  head?: string,
): string | undefined {
  let exact: string | undefined;
  let general: string | undefined;
  for (const row of rows) {
    const complexity = row.get("complexity");
    if (Array.isArray(complexity) || complexity instanceof Map)
      throw new Defer("reviewer selection: complexity is not hashable");
    if (row.get("role") !== "reviewer" || typeof complexity !== "string" || !TIER.has(complexity))
      continue;
    const rowBase = row.get("base");
    const rowHead = row.get("head");
    if (present(rowBase) || present(rowHead)) {
      const range = base !== undefined && base !== "" && head !== undefined && head !== "";
      if (range && rowBase === base && rowHead === head) exact = complexity;
    } else general = complexity;
  }
  return exact ?? general;
}

/** The scope `reviewerFloor` needs: the risk, the range, and the ledger rows read for it. */
export type FloorScope = {
  readonly risk: string;
  readonly base?: string | undefined;
  readonly head?: string | undefined;
  readonly rows: readonly YamlMap[];
};

/** `reviewer_floor(...)`: `authorFloor` with the complexity recorded for the scope. */
export function reviewerFloor(
  catalog: Catalog,
  assets: YamlMap,
  author: unknown,
  scope: FloorScope,
): number {
  const complexity = reviewerComplexity(scope.rows, scope.base, scope.head);
  return authorFloor(catalog, assets, author, scope.risk, complexity);
}
