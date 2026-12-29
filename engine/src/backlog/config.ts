import { repoAliases, repoKey, type Aliases } from "../commands/landing/identity.ts";
import { validPrefixes } from "../commands/plans/state-prefixes.ts";
import { preference } from "../core/assets.ts";
import { isWholeDecimal, markDecimal } from "../core/yaml-decimals.ts";
import { parseYaml, splitLines, strip, type YamlMap, type YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { defaultStatePrefixes, fold, type StatePrefixes } from "../plan-catalog/states.ts";
import { forgeRepo, UnsupportedBacklog } from "./identity.ts";

const defaults = { recurrence: 3, blocking: 4, severity: 2, reach: 1 };
const bands = { P0: 20, P1: 10, P2: 5 };
const policyIntMax = 2 ** 31 - 1;
const maxDepth = 128;
const deepIndent = pythonRegex("^[ -]{129}");
const flowOpen = pythonRegex("[[{]");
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
  const found = new Map<string, string[]>();
  if (typeof body !== "string") return new Map();
  for (const line of body.split("\n")) {
    const match = field.exec(line.replaceAll("ı", "i").replaceAll("İ", "I"));
    if (match === null) continue;
    const colon = line.indexOf(":");
    const key = strip(line.slice(0, colon)).toLowerCase();
    const list = found.get(key) ?? [];
    list.push(strip(line.slice(colon + 1)).toLowerCase());
    found.set(key, list);
  }
  const result = new Map<string, string>();
  found.forEach((list, key) => {
    if (list.length !== 1) return;
    const allowed = values.get(key);
    if (allowed === undefined) throw new UnsupportedBacklog("Unicode issue field label");
    const first = list[0];
    if (first !== undefined && allowed.includes(first)) result.set(key, first);
  });
  return result;
}

const positive = (n: unknown): n is number => typeof n === "number" && n > 0 && Number.isFinite(n);
const integer = (
  map: YamlMap,
  key: string,
  n: YamlValue | undefined,
  min: number,
  max: number,
): n is number =>
  typeof n === "number" && Number.isInteger(n) && !isWholeDecimal(map, key) && n >= min && n <= max;

const nonAscii = pythonRegex(String.raw`[^\x00-\x7f]`);
// Latin-1 letters only (without `×`, `÷`, `ß`), matching `INTERPRETED` in `host/text.ts`.
const latin1Text = pythonRegex(String.raw`^[\t\x20-\x7e\xc0-\xd6\xd8-\xde\xe0-\xf6\xf8-\xff]*\Z`);
const nodeSyntax = pythonRegex(String.raw`^[&*!|>]`);
const floating = (token: string) => token.includes(".") || token.toLowerCase().includes("e");

function admitNumber(token: string): void {
  // Keep numeric spellings within Python's minimum configurable integer digit limit.
  if (token.length > 640 || nonAscii.test(token))
    throw new UnsupportedBacklog("configuration numeral is outside the supported syntax");
  const n = Number(token);
  if (!Number.isFinite(n) || (!floating(token) && !Number.isSafeInteger(n)))
    throw new UnsupportedBacklog("unsafe numeric configuration");
}

/** Bounds what the shared parser would recurse into; Python's own limit differs. */
function tooDeep(source: string): boolean {
  const flows = source.split(flowOpen).length - 1;
  return flows > maxDepth || splitLines(source).some((line) => deepIndent.test(line));
}

function configuration(source: unknown, project = false): YamlMap | null {
  if (typeof source !== "string")
    throw new UnsupportedBacklog("configuration requires original text");
  if (source === "") return new Map();
  if (project) return projectPriority(source);
  const assets = parseYaml(source, {
    pythonNumerals: true,
    number: admitNumber,
    wholeDecimal: markDecimal,
    plain: (token) => {
      if (!latin1Text.test(token) || nodeSyntax.test(token))
        throw new UnsupportedBacklog("unmodeled plain YAML text");
    },
    discarded: () => {
      throw new UnsupportedBacklog("ambiguous assets YAML");
    },
  });
  if (assets instanceof Map) return assets;
  if (assets === null) return new Map();
  throw new UnsupportedBacklog("assets must be a mapping");
}

const jsonToken = pythonRegex(
  String.raw`"(?:[^"\\]|\\.)*"|[{}\[\]]|-?(?:Infinity|[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)|NaN`,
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
      markDecimal(map, key, floating(token));
      map.set(key, entry);
    } else if (entry === null || typeof entry === "string" || typeof entry === "boolean") {
      map.set(key, entry);
    } else map.set(key, policyMap(entry, spellings[key]));
  }
  return map;
}

function projectPriority(text: string, strict = false): YamlMap | null {
  if (text === "") return new Map();
  let depth = 0;
  const spellings = text.replaceAll(jsonToken, (token) => {
    if (token.startsWith('"')) return token;
    if (token === "{" || token === "[") {
      if (++depth > 256) throw new UnsupportedBacklog("priority JSON nesting is too deep");
    } else if (token === "}" || token === "]") depth--;
    else {
      admitNumber(token);
      return JSON.stringify(token);
    }
    return token;
  });
  let project: YamlMap | null;
  try {
    project = policyMap(JSON.parse(text), JSON.parse(spellings));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const levels = project?.get("thresholds");
  if (strict) {
    requireKeys(project ?? undefined, priorityKeys);
    requireKeys(levels, Object.keys(bands));
  }
  if (levels instanceof Map)
    for (const key of levels.keys()) if (!Object.hasOwn(bands, key)) levels.delete(key);
  return project;
}

function validThresholds(levels: YamlMap, project = false): boolean {
  for (const [key, n] of Array.from(levels)) {
    if (!Object.hasOwn(bands, key) || !positive(n) || n > 1e100 || (project && n === 1e100))
      return false;
  }
  return true;
}

function validRawPriority(source: YamlMap): boolean {
  for (const [key, value] of Array.from(source)) {
    if (key === "enabled" && typeof value !== "boolean") return false;
    if (key === "default_reach" && value !== "repo" && value !== "skill") return false;
    if (key === "skill_reach" && !integer(source, key, value, 2, policyIntMax)) return false;
    if (key === "thresholds" && (!(value instanceof Map) || !validThresholds(value, true)))
      return false;
  }
  return true;
}

function validWeights(raw: YamlMap): boolean {
  for (const [key, n] of Array.from(raw)) {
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
  if (integer(source, "skill_reach", skill, 2, 1000)) cfg.skillReach = skill;
  else if (skill !== undefined && skill !== null) valid = false;
  if (levels instanceof Map && validThresholds(levels)) {
    levels.forEach((n, key) => {
      cfg.thresholds[key as keyof PriorityConfig["thresholds"]] = Number(n);
    });
  } else if (levels !== undefined && levels !== null) valid = false;
  return valid;
}

/** Accept original assets YAML and the Priority field's original JSON to preserve numerals. */
export function priorityConfig(assetsText = "", priorityJson = ""): PriorityConfig {
  return configuredPriority(configuration(assetsText), configuration(priorityJson, true));
}

function configuredPriority(assets: YamlMap | null, project: YamlMap | null): PriorityConfig {
  const cfg: PriorityConfig = {
    enabled: true,
    defaultReach: "repo",
    skillReach: 2,
    thresholds: { ...bands },
  };
  const local = preference(assets ?? new Map(), "priority");
  const validLocal = !(local instanceof Map) || setPriority(cfg, local);
  const validProject = project !== null && validRawPriority(project) && setPriority(cfg, project);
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
  const own = policyRepo !== null && policyRepo !== "" && repo === policyRepo;
  return own && (qualified === "" || qualified === policyForge) ? local : global;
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
  max = policyIntMax,
): number {
  if (!(map instanceof Map)) return fallback;
  const n = map.get(key);
  return integer(map, key, n, min, max) ? n : fallback;
}

/** Accept original assets YAML so integer-only preferences retain their scalar type. */
export function backlogPreferences(assetsText = ""): Preferences {
  return preferencesFrom(configuration(assetsText) ?? new Map());
}

export function promotionConfig(
  assetsText = "",
  priorityJson = "",
): { config: PriorityConfig; prefs: Preferences; reach: "repo" | "skill" | null } {
  const assets = configuration(assetsText) ?? new Map();
  const project = configuration(priorityJson, true);
  const rawReach = project?.get("default_reach");
  // Python skips null overrides but reports an explicit null reach.
  for (const key of ["enabled", "default_reach", "skill_reach", "thresholds"]) {
    if (project?.get(key) === null) project.delete(key);
  }
  return {
    config: configuredPriority(assets, project),
    prefs: preferencesFrom(assets),
    reach: rawReach === null || rawReach === "skill" ? rawReach : "repo",
  };
}

function preferencesFrom(assets: YamlMap): Preferences {
  const backlog = preference(assets, "backlog");
  const board = preference(assets, "board");
  const weights = { ...defaults },
    raw = preference(assets, "backlog.weights");
  if (raw instanceof Map && validWeights(raw)) {
    raw.forEach((n, key) => {
      weights[key as keyof Weights] = Number(n);
    });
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
    threshold: preferredInt(backlog, "auto_signal_threshold", 1, 2, Number.MAX_SAFE_INTEGER),
    forgeCacheTtlSeconds: preferredInt(board, "forge_cache_ttl_seconds", 0, 1800),
    forgeBatchSize: preferredInt(board, "forge_batch_size", 1, 100),
  };
}

function preferenceOr(backlog: YamlValue | undefined, key: string, fallback: number): number {
  if (!(backlog instanceof Map)) return fallback;
  const value = backlog.get(key);
  return positive(value) ? value : fallback;
}

const priorityKeys = ["enabled", "default_reach", "skill_reach", "thresholds"];
const preferenceKeys = new Map([
  [
    "backlog",
    "weights half_life_days blocking_window_days signal_dedup_hours auto_signal_threshold".split(
      " ",
    ),
  ],
  ["backlog.weights", Object.keys(defaults)],
  ["priority", priorityKeys],
  ["priority.thresholds", Object.keys(bands)],
]);

function requireKeys(value: YamlValue | undefined, keys: readonly string[]): void {
  if (value instanceof Map && [...value.keys()].some((key) => !keys.includes(key)))
    throw new UnsupportedBacklog("unknown backlog configuration key");
}

// Provider IDs affect Python's effective asset view even though the ranker does not use providers.
function admitAssetView(assets: YamlMap): void {
  const providers = assets.get("providers");
  const ids = new Set<string>();
  if (Array.isArray(providers))
    for (const provider of providers) {
      const id = provider instanceof Map ? provider.get("id") : undefined;
      if (typeof id !== "string" || id === "") continue;
      if (nonAscii.test(id) || ids.has(id.toLowerCase()))
        throw new UnsupportedBacklog("unmodeled provider identity");
      ids.add(id.toLowerCase());
    }
  const harnesses = assets.get("harnesses");
  if (harnesses instanceof Map)
    for (const scope of harnesses.values()) {
      const overlay = scope instanceof Map ? scope.get("preferences") : undefined;
      if (
        overlay instanceof Map &&
        ["backlog", "board", "ledger", "priority", "retro"].some((key) => overlay.has(key))
      )
        throw new UnsupportedBacklog("harness overrides backlog preferences");
    }
}

/** Parse each source once, retaining the syntax Python uses to distinguish ints from floats. */
export function admitBacklogConfig(assetsText: string): {
  aliases: Aliases;
  routes: Map<string, string>;
  prefs: Preferences;
  planDefaults: {
    repo: string | null;
    customStates: boolean;
    statePrefixes: StatePrefixes | undefined;
  };
  global: PriorityConfig;
  project: (source: string) => PriorityConfig;
} {
  // Only admission bounds depth; the B2 readers keep what they accept today.
  if (tooDeep(assetsText)) throw new UnsupportedBacklog("configuration nesting is too deep");
  const assets = configuration(assetsText) ?? new Map<string, YamlValue>();
  admitAssetView(assets);
  for (const [key, keys] of Array.from(preferenceKeys)) requireKeys(preference(assets, key), keys);
  const aliases = repoAliases(assets);
  if ([...aliases].some(([key, value]) => !latin1Text.test(key) || !latin1Text.test(value)))
    throw new UnsupportedBacklog("unmodeled repository alias");
  const planRepo = preference(assets, "board.default_repo");
  const rawPrefixes = preference(assets, "board.state_prefixes");
  const statePrefixes =
    rawPrefixes instanceof Map ? validPrefixes(rawPrefixes) : defaultStatePrefixes;
  return {
    aliases,
    routes: configuredRoutes(preference(assets, "retro.upstream_auto"), aliases),
    prefs: preferencesFrom(assets),
    planDefaults: {
      repo: typeof planRepo === "string" ? planRepo : null,
      customStates: rawPrefixes instanceof Map && statePrefixes === undefined,
      statePrefixes: statePrefixes === undefined ? undefined : fold(statePrefixes),
    },
    global: configuredPriority(assets, new Map()),
    project: (source: string) => configuredPriority(assets, projectPriority(source, true)),
  };
}

function configuredRoutes(value: YamlValue | undefined, aliases: Aliases): Map<string, string> {
  const canonical = new Map([...aliases].map(([key, name]) => [key.toLowerCase(), name]));
  const routes = new Map<string, string>();
  if (Array.isArray(value))
    for (const entry of value) {
      const repo = forgeRepo(typeof entry === "string" ? entry : null);
      if (repo === null) return new Map();
      const key = repoKey(repo);
      routes.set("skill:" + key, canonical.get(key) ?? key);
    }
  return routes;
}
