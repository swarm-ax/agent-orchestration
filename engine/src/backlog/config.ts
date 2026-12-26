import { preference } from "../core/assets.ts";
import { isWholeDecimal, markDecimal } from "../core/yaml-decimals.ts";
import { parseYaml, strip, type YamlMap, type YamlValue } from "../core/yaml.ts";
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
    const colon = line.indexOf(":");
    const key = strip(line.slice(0, colon)).toLowerCase();
    const allowed = values.get(key);
    if (allowed === undefined) throw new UnsupportedBacklog("Unicode issue field label");
    const value = strip(line.slice(colon + 1)).toLowerCase();
    if (seen.has(key)) result.delete(key);
    else if (allowed.includes(value)) result.set(key, value);
    seen.add(key);
  }
  return result;
}

const positive = (n: unknown): n is number => typeof n === "number" && n > 0 && Number.isFinite(n);
const integer = (map: YamlMap, key: string, n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && !isWholeDecimal(map, key);

function checked(map: YamlMap, key: string, n: YamlValue | undefined): YamlValue | undefined {
  if (
    typeof n === "number" &&
    (Number.isInteger(n) || !Number.isFinite(n)) &&
    !Number.isSafeInteger(n) &&
    !isWholeDecimal(map, key)
  )
    throw new UnsupportedBacklog("unsafe numeric configuration");
  return n;
}

function rawText(source: unknown): string {
  if (typeof source !== "string")
    throw new UnsupportedBacklog("configuration requires original text");
  return source;
}

function localAssets(source: string): YamlMap {
  const parsed = parseYaml(rawText(source), { pythonNumerals: true, wholeDecimal: markDecimal });
  if (parsed === null) return new Map();
  if (!(parsed instanceof Map)) throw new UnsupportedBacklog("assets must be a mapping");
  return parsed;
}

const jsonToken = pythonRegex(
  String.raw`"(?:[^"\\]|\\.)*"|-?(?:Infinity|[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)|NaN`,
  "g",
);
const record = (n: unknown): n is Record<string, unknown> =>
  typeof n === "object" && n !== null && !Array.isArray(n);

function policyMap(value: unknown, spellings: unknown): YamlMap | null {
  if (!record(value) || !record(spellings)) return null;
  const map: YamlMap = new Map();
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "number") {
      const token = spellings[key];
      if (typeof token !== "string") throw new UnsupportedBacklog("missing policy number spelling");
      markDecimal(map, key, token.includes(".") || token.toLowerCase().includes("e"));
      map.set(key, entry);
    } else if (entry === null || typeof entry === "string" || typeof entry === "boolean") {
      map.set(key, entry);
    } else map.set(key, policyMap(entry, spellings[key]) ?? []);
  }
  return map;
}

function projectPriority(source: string): YamlMap | null {
  const text = rawText(source);
  if (text === "") return new Map();
  let spellings: unknown;
  try {
    spellings = JSON.parse(
      text.replaceAll(jsonToken, (token) =>
        token.startsWith('"') ? token : JSON.stringify(token),
      ),
    );
  } catch {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new UnsupportedBacklog("unsupported JSON priority policy");
  }
  return policyMap(value, spellings);
}

function validThresholds(
  levels: YamlMap,
  thresholds: PriorityConfig["thresholds"],
  project = false,
): boolean {
  for (const [key, value] of levels) {
    const n = checked(levels, key, value);
    if (!Object.hasOwn(thresholds, key) || !positive(n) || n > 1e100 || (project && n === 1e100))
      return false;
  }
  return true;
}

function validRawPriority(source: YamlMap, thresholds: PriorityConfig["thresholds"]): boolean {
  for (const [key, value] of source) {
    if (key === "enabled" && typeof value !== "boolean") return false;
    if (key === "default_reach" && value !== "repo" && value !== "skill") return false;
    if (key === "skill_reach") {
      const skill = checked(source, key, value);
      if (!integer(source, key, skill) || skill <= 1) return false;
    }
    if (
      key === "thresholds" &&
      (!(value instanceof Map) || !validThresholds(value, thresholds, true))
    )
      return false;
  }
  return true;
}

function validWeights(raw: YamlMap): boolean {
  for (const [key, value] of raw) {
    const n = checked(raw, key, value);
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

/** Accept original assets YAML and the Priority field's original JSON to preserve numerals. */
export function priorityConfig(assetsText = "", priorityJson = ""): PriorityConfig {
  const cfg: PriorityConfig = {
    enabled: true,
    defaultReach: "repo",
    skillReach: 2,
    thresholds: { P0: 20, P1: 10, P2: 5 },
  };
  const local = preference(localAssets(assetsText), "priority");
  const project = projectPriority(priorityJson);
  const validLocal = !(local instanceof Map) || setPriority(cfg, local);
  const validProject =
    project !== null && validRawPriority(project, cfg.thresholds) && setPriority(cfg, project);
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
  const n = checked(map, key, map.get(key));
  if (!integer(map, key, n) || n < min) return fallback;
  return n;
}

/** Accept original assets YAML so integer-only preferences retain their scalar type. */
export function backlogPreferences(assetsText = ""): Preferences {
  const assets = localAssets(assetsText);
  const backlog = preference(assets, "backlog");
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
    halfLifeDays: preferenceOr(backlog, "half_life_days", 7),
    blockingWindowDays: preferenceOr(backlog, "blocking_window_days", 7),
    signalDedupHours: preferenceOr(backlog, "signal_dedup_hours", 24),
    threshold: preferredInt(backlog, "auto_signal_threshold", 1, 2),
    forgeCacheTtlSeconds: preferredInt(
      preference(assets, "board"),
      "forge_cache_ttl_seconds",
      0,
      1800,
    ),
    forgeBatchSize: preferredInt(preference(assets, "board"), "forge_batch_size", 1, 100),
  };
}

function preferenceOr(backlog: YamlValue | undefined, key: string, fallback: number): number {
  if (!(backlog instanceof Map)) return fallback;
  const value = checked(backlog, key, backlog.get(key));
  return positive(value) ? value : fallback;
}
