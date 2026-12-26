import { preference } from "../core/assets.ts";
import { isWholeDecimal } from "../core/yaml-decimals.ts";
import { strip, type YamlMap, type YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { UnsupportedBacklog } from "./identity.ts";

const defaults = { recurrence: 3, blocking: 4, severity: 2, reach: 1 };
export type Weights = typeof defaults;
export type PriorityConfig = {
  enabled: boolean;
  defaultReach: string;
  skillReach: number;
  thresholds: { P0: number; P1: number; P2: number };
};

const field = pythonRegex("^[ \t]*(Priority|Reach|Recurs|Effort):[ \t]*([^\r\n]*)$", "im");
const values = new Map([
  ["priority", ["p0", "p1", "p2", "p3"]],
  ["reach", ["skill", "repo"]],
  ["recurs", ["by-design"]],
  ["effort", ["s", "m", "l"]],
]);

export function issueFields(body: unknown): Map<string, string> {
  const result = new Map<string, string>(),
    seen = new Set<string>();
  if (typeof body !== "string") return result;
  for (const line of body.split("\n")) {
    const match = field.exec(line.replaceAll("ı", "i").replaceAll("İ", "I"));
    if (match === null) continue;
    const label = line.slice(0, line.indexOf(":"));
    if (label.includes("ı") || label.includes("İ"))
      throw new UnsupportedBacklog("Unicode issue field label");
    const key = (match[1] ?? "").toLowerCase();
    const value = strip(line.slice(line.indexOf(":") + 1)).toLowerCase();
    if (seen.has(key)) result.delete(key);
    else if (values.get(key)?.includes(value) === true) result.set(key, value);
    seen.add(key);
  }
  return result;
}

const positive = (n: unknown): n is number => typeof n === "number" && n > 0 && Number.isFinite(n);
const integer = (map: YamlMap, key: string, n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && !isWholeDecimal(map, key);

function validThresholds(levels: YamlMap, thresholds: PriorityConfig["thresholds"]): boolean {
  for (const [key, n] of levels) {
    if (!Object.hasOwn(thresholds, key) || !positive(n) || n > 1e100) return false;
  }
  return true;
}

function validWeights(raw: YamlMap): boolean {
  for (const [key, n] of raw) {
    if (!Object.hasOwn(defaults, key) || (n !== 0 && !positive(n))) return false;
  }
  return true;
}

function setPriority(cfg: PriorityConfig, source: YamlMap): boolean {
  const enabled = source.get("enabled"),
    reach = source.get("default_reach");
  const skill = source.get("skill_reach"),
    levels = source.get("thresholds");
  let valid = true;
  if (typeof enabled === "boolean") cfg.enabled = enabled;
  else if (enabled !== undefined && enabled !== null) valid = false;
  if (reach === "repo" || reach === "skill") cfg.defaultReach = reach;
  else if (reach !== undefined && reach !== null) valid = false;
  if (integer(source, "skill_reach", skill) && skill > 1 && skill <= 1000) cfg.skillReach = skill;
  else if (skill !== undefined && skill !== null) valid = false;
  if (levels instanceof Map && validThresholds(levels, cfg.thresholds)) {
    for (const [key, n] of levels)
      cfg.thresholds[key as keyof PriorityConfig["thresholds"]] = Number(n);
  } else if (levels !== undefined && levels !== null) valid = false;
  return valid;
}

export function priorityConfig(assets: YamlMap, project: YamlMap = new Map()): PriorityConfig {
  const cfg: PriorityConfig = {
    enabled: true,
    defaultReach: "repo",
    skillReach: 2,
    thresholds: { P0: 20, P1: 10, P2: 5 },
  };
  const local = preference(assets, "priority");
  const validLocal = !(local instanceof Map) || setPriority(cfg, local);
  const validProject = setPriority(cfg, project);
  const { P0, P1, P2 } = cfg.thresholds;
  cfg.enabled = cfg.enabled && validLocal && validProject && P0 >= P1 && P1 >= P2;
  return cfg;
}

export function itemConfig(
  repo: string | null,
  qualified: string,
  policyRepo: string | null,
  policyForge: string | null,
  local: PriorityConfig,
  global: PriorityConfig,
): PriorityConfig {
  return policyRepo !== null &&
    policyRepo !== "" &&
    repo === policyRepo &&
    (qualified === "" || qualified === policyForge)
    ? local
    : global;
}

type Preferences = {
  weights: Weights;
  halfLifeDays: number;
  blockingWindowDays: number;
  signalDedupHours: number;
  threshold: number;
  forgeCacheTtlSeconds: number;
  forgeBatchSize: number;
};

function preferredInt(
  map: YamlValue | undefined,
  key: string,
  min: number,
  fallback: number,
): number {
  if (!(map instanceof Map)) return fallback;
  const n = map.get(key);
  if (n === Infinity) throw new UnsupportedBacklog("unsafe integer preference");
  if (!integer(map, key, n) || n < min) return fallback;
  if (!Number.isSafeInteger(n)) throw new UnsupportedBacklog("unsafe integer preference");
  return n;
}

export function backlogPreferences(assets: YamlMap): Preferences {
  const weights = { ...defaults },
    raw = preference(assets, "backlog.weights");
  if (raw instanceof Map && validWeights(raw)) {
    for (const [key, n] of raw) weights[key as keyof Weights] = Number(n);
  }
  const scale = Math.max(1, ...Object.values(weights).map((n) => n / 1e100));
  return {
    weights: {
      recurrence: weights.recurrence / scale,
      blocking: weights.blocking / scale,
      severity: weights.severity / scale,
      reach: weights.reach / scale,
    },
    halfLifeDays: preferenceOr(assets, "backlog.half_life_days", 7),
    blockingWindowDays: preferenceOr(assets, "backlog.blocking_window_days", 7),
    signalDedupHours: preferenceOr(assets, "backlog.signal_dedup_hours", 24),
    threshold: preferredInt(preference(assets, "backlog"), "auto_signal_threshold", 1, 2),
    forgeCacheTtlSeconds: preferredInt(
      preference(assets, "board"),
      "forge_cache_ttl_seconds",
      0,
      1800,
    ),
    forgeBatchSize: preferredInt(preference(assets, "board"), "forge_batch_size", 1, 100),
  };
}

function preferenceOr(assets: YamlMap, key: string, fallback: number): number {
  const value = preference(assets, key);
  return positive(value) ? value : fallback;
}
