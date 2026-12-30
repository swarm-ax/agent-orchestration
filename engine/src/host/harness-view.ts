// `orch_harness.py`: the settings one harness sees over the shared provider pools, the alias
// collisions between those pools, and the pools that probe one account.
import { realPath } from "../commands/selection/policy-links.ts";
import { expandUser, pyJoin } from "../commands/shared/paths.ts";
import { deferNow } from "../commands/shared/result.ts";
import { isWholeDecimal, mergePreferences } from "../core/assets.ts";
import { markDecimal } from "../core/yaml-decimals.ts";
import { strip, type YamlMap, type YamlValue } from "../core/yaml.ts";
import { casefold } from "../plan-catalog/states.ts";
import { inferProbe, UNPROVEN } from "./quirks.ts";
import { HARNESS_ID, interpreted, PROVIDER_ID, pyPrintable } from "./text.ts";
import { openThread } from "./thread.ts";

/** Scope (`undefined` for every harness) to casefolded alias to the pools that claim it. */
export type AliasTargets = Map<string | undefined, Map<string, Set<string>>>;

/** `_alias_targets`: an alias list or scope Python reports as an issue defers. */
export function aliasTargets(
  pools: readonly { id: string; aliases: YamlValue | undefined }[],
): AliasTargets {
  const targets: AliasTargets = new Map();
  const add = (scope: string | undefined, names: YamlValue, pool: string): void => {
    if (!Array.isArray(names)) return deferNow("invalid provider aliases");
    for (const name of names) {
      if (typeof name !== "string" || !PROVIDER_ID.test(name))
        return deferNow("invalid provider aliases");
      const byAlias = targets.get(scope) ?? new Map<string, Set<string>>();
      const key = casefold(name);
      byAlias.set(key, (byAlias.get(key) ?? new Set<string>()).add(pool));
      targets.set(scope, byAlias);
    }
  };
  for (const { id, aliases } of pools) {
    if (aliases === undefined) continue;
    if (!(aliases instanceof Map)) add(undefined, aliases, id);
    else
      for (const [scope, names] of Array.from(aliases)) {
        if (!HARNESS_ID.test(scope)) deferNow("invalid provider alias scope");
        add(scope, typeof names === "string" ? [names] : names, id);
      }
  }
  return targets;
}

/** The pools that the global aliases and this harness's aliases give an alias. */
export function aliasOwners(
  targets: AliasTargets,
  harness: string | undefined,
  key: string,
): Set<string> {
  const owners = new Set(targets.get(undefined)?.get(key));
  if (harness !== undefined)
    for (const owner of targets.get(harness)?.get(key) ?? []) owners.add(owner);
  return owners;
}

function section(config: YamlMap, name: string): YamlMap {
  const value = config.get(name);
  return value instanceof Map ? value : new Map();
}

/** `_provider_overrides`: the valid fields per pool; `undefined` leaves every pool offered. */
function providerOverrides(
  scope: YamlMap,
  ids: ReadonlySet<string>,
): Map<string, YamlMap> | undefined {
  if (!scope.has("providers")) return undefined;
  const overrides = new Map<string, YamlMap>();
  for (const [id, raw] of Array.from(section(scope, "providers"))) {
    if (!ids.has(id) || !(raw instanceof Map)) continue;
    const fields: YamlMap = new Map();
    const tier = raw.get("service_tier");
    if (tier === "default" || tier === "fast" || tier === "fast-when-approved")
      fields.set("service_tier", tier);
    const effort = raw.get("effort_key");
    if (typeof effort === "string" && strip(effort) !== "" && pyPrintable(effort))
      fields.set("effort_key", effort);
    overrides.set(id, fields);
  }
  return overrides;
}

/** The overridden pool rows, keeping which retained slots were written as decimals. */
function overridePools(assets: YamlMap, overrides: ReadonlyMap<string, YamlMap>): void {
  const rows = assets.get("providers");
  if (!Array.isArray(rows)) return;
  const merged = rows.map((pool) => {
    const id = pool instanceof Map ? pool.get("id") : undefined;
    const fields = typeof id === "string" ? overrides.get(id) : undefined;
    return fields === undefined ? pool : mergePreferences(pool, fields);
  });
  for (const at of rows.keys()) markDecimal(merged, String(at), isWholeDecimal(rows, String(at)));
  assets.set("providers", merged);
}

/** `_preferences`: approvals and the model avoid list stay shared across harnesses. */
function overlayPreferences(scope: YamlMap): YamlMap {
  const preferences = copyMap(section(scope, "preferences"));
  for (const key of ["models", "approved_emergency", "approved_fast"]) preferences.delete(key);
  if (preferences.get("retro") === null) preferences.delete("retro");
  if (!(preferences.get("review") instanceof Map)) preferences.delete("review");
  return preferences;
}

function overlayRoutines(scope: YamlMap): YamlMap {
  const none: YamlMap = new Map();
  const tick = section(section(scope, "routines"), "tick");
  const interval = tick.get("interval_minutes");
  if (typeof interval !== "number" || !Number.isInteger(interval) || interval <= 0) return none;
  if (isWholeDecimal(tick, "interval_minutes")) return none;
  const own: YamlMap = new Map();
  own.set("interval_minutes", interval);
  const routines: YamlMap = new Map();
  routines.set("tick", own);
  return routines;
}

function overlayAdapters(scope: YamlMap): Map<string, string> {
  const adapters = section(scope, "adapters");
  const found = new Map<string, string>();
  for (const [key, names] of [
    ["snapshot", ["codex", "t3"]],
    ["dispatch", ["t3", "claude", "codex", "normalized"]],
  ] as const) {
    const value = adapters.get(key);
    if (typeof value === "string" && (names as readonly string[]).includes(value))
      found.set(key, value);
  }
  return found;
}

type Pool = YamlMap & { get(key: "id"): string };

/** `_pool_rows`: the mappings that carry a non-empty string ID. */
function poolRows(assets: YamlMap): Pool[] {
  const rows = assets.get("providers");
  return (Array.isArray(rows) ? rows : []).filter((pool): pool is Pool => {
    const id = pool instanceof Map ? pool.get("id") : undefined;
    return typeof id === "string" && id !== "";
  });
}

/** @public the shape of `effectiveAssets`. */
export type HarnessAssets = {
  /** The assets with this harness's pool overrides, preferences and routines merged. */
  assets: YamlMap;
  harness: string | undefined;
  /** The overlay's pool allowlist; `undefined` offers every pool. */
  providerIds: ReadonlySet<string> | undefined;
  adapters: ReadonlyMap<string, string>;
  /** `preferences.review.cross_family_high_risk` as the overlay itself sets it. */
  reviewRequirement: boolean | "strict" | undefined;
  /** `canonical_provider`: the shared pool a discovered provider ID reads and writes. */
  canonicalProvider(provider: string): string;
  /** `offers`: discovery within the allowlist, in the spelling dispatch needs. */
  offers(available: readonly string[]): string[];
};

type PoolRow = { id: string; aliases: YamlValue | undefined };
type PoolLookup = {
  /** Validates the IDs and aliases now; a lookup does it at its first call. */
  index: () => void;
  owners: (key: string, harness: string | undefined) => Set<string>;
  canonicalProvider: (provider: string, harness: string | undefined) => string;
};

const rowsOf = (pools: readonly Pool[]): PoolRow[] =>
  pools.map((pool) => ({ id: pool.get("id"), aliases: pool.get("aliases") }));

/** `canonical_provider` over the pools; what Python raises on defers, at `index` or a lookup. */
function poolLookup(rows: readonly PoolRow[]): PoolLookup {
  let built: { targets: AliasTargets; ids: Map<string, string> } | undefined;
  const index = (): NonNullable<typeof built> => {
    if (built !== undefined) return built;
    const ids = new Map<string, string>();
    for (const { id } of rows) ids.set(casefold(id), id);
    if (ids.size !== rows.length) deferNow("providers repeat an ID");
    built = { ids, targets: aliasTargets(rows) };
    return built;
  };
  const owners = (key: string, harness: string | undefined): Set<string> => {
    const { targets, ids } = index();
    const found = aliasOwners(targets, harness, key);
    const own = ids.get(key);
    if (found.size > 0 && own !== undefined) found.add(own);
    return found;
  };
  const canonicalProvider = (provider: string, harness: string | undefined): string => {
    const { targets, ids } = index();
    const key = casefold(interpreted(provider));
    const found = owners(key, harness);
    if (found.size === 0 && harness === undefined && !ids.has(key))
      for (const scope of Array.from(targets.values()))
        for (const owner of scope.get(key) ?? new Set<string>()) found.add(owner);
    if (found.size > 1) return deferNow("ambiguous provider alias");
    return [...found][0] ?? ids.get(key) ?? provider;
  };
  return { index, owners, canonicalProvider };
}

type Caller = Parameters<typeof openThread>[0];

/** One index over the pools; each lookup reads the harness this caller's environment names. */
export function callerLookup(
  rows: readonly PoolRow[],
  input: Caller,
): { index: () => void; canonicalProvider: (provider: string) => string } {
  const { index, canonicalProvider } = poolLookup(rows);
  return {
    index,
    canonicalProvider: (provider: string) => canonicalProvider(provider, openThread(input).harness),
  };
}

/** `deepcopy`, keeping which numbers were written as decimals. */
function copyValue(value: YamlValue): YamlValue {
  if (Array.isArray(value)) {
    const copy = value.map(copyValue);
    for (const at of value.keys()) markDecimal(copy, String(at), isWholeDecimal(value, String(at)));
    return copy;
  }
  return value instanceof Map ? copyMap(value) : value;
}

function copyMap(value: YamlMap): YamlMap {
  const copy: YamlMap = new Map();
  for (const [key, item] of Array.from(value)) {
    copy.set(key, copyValue(item));
    markDecimal(copy, key, isWholeDecimal(value, key));
  }
  return copy;
}

/**
 * `HarnessAssets`: an independent view of the assets for one invocation. A caller that reads
 * `routines` must parse with `trackDecimals`: Python drops `interval_minutes: 30.0`.
 *
 * @public the readers that still defer on a `harnesses:` section take this view.
 */
export function effectiveAssets(source: YamlMap, harness: string | undefined): HarnessAssets {
  const raw = copyMap(source);
  const scopes = raw.has("harnesses") ? raw.get("harnesses") : new Map<string, YamlValue>();
  const own = scopes instanceof Map && harness !== undefined ? scopes.get(harness) : undefined;
  const absent = harness === undefined || !(scopes instanceof Map) || !scopes.has(harness);
  const malformed = !(scopes instanceof Map) || (!absent && !(own instanceof Map));
  const scope: YamlMap = own instanceof Map ? own : new Map();
  const pools = poolRows(raw);
  const overrides = malformed
    ? new Map<string, YamlMap>()
    : providerOverrides(scope, new Set(pools.map((pool) => pool.get("id"))));
  const providerIds = overrides === undefined ? undefined : new Set(overrides.keys());
  if (overrides !== undefined && overrides.size > 0) overridePools(raw, overrides);
  const preferences = overlayPreferences(scope);
  const routines = overlayRoutines(scope);
  const review = preferences.get("review");
  const required = review instanceof Map ? review.get("cross_family_high_risk") : undefined;
  if (preferences.size > 0 || routines.size > 0) {
    raw.set(
      "preferences",
      mergePreferences(raw.get("preferences"), mergePreferences(routines, preferences)),
    );
    // The slot holds a map now, whatever scalar the file wrote there.
    markDecimal(raw, "preferences", false);
  }
  // Aliases as they were on opening: a later edit of the view does not reach the index.
  const { index, owners, canonicalProvider } = poolLookup(
    rowsOf(pools).map(({ id, aliases }) => ({
      id,
      aliases: aliases === undefined ? undefined : copyValue(aliases),
    })),
  );
  return {
    assets: raw,
    harness,
    providerIds,
    adapters: overlayAdapters(scope),
    reviewRequirement:
      typeof required === "boolean" || required === "strict" ? required : undefined,
    canonicalProvider: (provider) => canonicalProvider(provider, harness),
    offers: (available) => {
      index();
      return available.filter((pair) => {
        const at = pair.indexOf(":");
        const [provider, model] = [pair.slice(0, at), pair.slice(at + 1)];
        // A malformed entry stays for the caller's validation of the list.
        if (at <= 0 || strip(model) === "") return true;
        if (owners(casefold(interpreted(provider)), harness).size > 1) return false;
        return providerIds === undefined || providerIds.has(canonicalProvider(provider, harness));
      });
    },
  };
}

/** Quote ordinary IDs as before and escape unusual IDs for a single-line diagnostic. */
function quoted(id: string): string {
  return PROVIDER_ID.test(id) ? `'${id}'` : JSON.stringify(id);
}

/**
 * The collision errors of `configuration_issues`: repeated pool IDs, then each alias that leads to
 * a second pool.
 *
 * @public `check --assets` reports these once it answers for harness overlays.
 */
export function aliasCollisions(assets: YamlMap): string[] {
  const pools = poolRows(assets);
  const errors: string[] = [];
  const seen = new Set<string>();
  const ids = new Set<string>();
  for (const pool of pools) {
    const id = pool.get("id");
    if (seen.has(casefold(id)))
      errors.push(`assets providers: duplicate canonical provider ID ${quoted(id)}`);
    seen.add(casefold(id));
    ids.add(id);
  }
  const targets = aliasTargets(rowsOf(pools));
  for (const [scope, local] of Array.from(targets)) {
    const path =
      scope === undefined
        ? "assets global provider aliases"
        : `assets provider aliases for ${scope}`;
    for (const alias of [...local.keys()].toSorted()) {
      const options = aliasOwners(targets, scope, alias);
      for (const id of ids) if (casefold(id) === alias) options.add(id);
      if (options.size > 1)
        errors.push(`${path}: ${quoted(alias)} points to more than one shared pool`);
    }
  }
  return errors;
}

/** The assets with the calling harness's preferences; its pool overrides are not modelled here. */
export function effectivePreferences(raw: YamlMap, input: Caller): YamlMap {
  const { harness } = openThread(input);
  const scopes = raw.get("harnesses");
  const scope = harness !== undefined && scopes instanceof Map ? scopes.get(harness) : undefined;
  if (!(scope instanceof Map)) return raw;
  const providers = scope.get("providers");
  if (providers instanceof Map && providers.size > 0)
    deferNow("harness provider overrides need Python");
  return effectiveAssets(raw, harness).assets;
}

type Host = { cwd: string; env: Readonly<Record<string, string | undefined>> };

/** `os.path.realpath(os.path.expanduser(path))` from the caller's directory. */
function resolved(path: string, host: Host): string {
  const home = expandUser(path, host.env.HOME) ?? deferNow("a probe account path needs Python");
  return realPath(pyJoin(host.cwd, home));
}

/** What tells two pools' probes apart: the account home, or the whole probe of another kind. */
function probeAccount(probe: YamlMap, kind: string, host: Host): [string, string | YamlMap] {
  if (kind === "antigravity") {
    const home = probe.get("home");
    return [kind, resolved(typeof home === "string" && strip(home) !== "" ? home : "~", host)];
  }
  if (kind !== "claude" && kind !== "codex") return [kind, probe];
  const [key, variable, fallback] =
    kind === "claude"
      ? ["config_dir", "CLAUDE_CONFIG_DIR", "~/.claude"]
      : ["codex_home", "CODEX_HOME", "~/.codex"];
  const path = probe.get(key);
  const named = host.env[variable];
  const home = named === undefined || named === "" ? fallback : named;
  const set = typeof path === "string" && path !== "" ? path : home;
  return [kind, resolved(set, host)];
}

/** Python `==` over YAML values: `True == 1`, `-0 == 0`; an inexact number defers. */
function sameValue(left: YamlValue, right: YamlValue): boolean {
  if (Array.isArray(left))
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, at) => sameValue(item, right[at] as YamlValue))
    );
  if (left instanceof Map) {
    if (!(right instanceof Map) || left.size !== right.size) return false;
    for (const [key, item] of Array.from(left.entries()))
      if (!right.has(key) || !sameValue(item, right.get(key) ?? null)) return false;
    return true;
  }
  const [a, b] = [left, right].map((each) => {
    if (typeof each === "number" && !(Math.abs(each) <= Number.MAX_SAFE_INTEGER))
      return deferNow("a probe number needs Python");
    return typeof each === "boolean" ? Number(each) : each;
  });
  return a === b;
}

/**
 * `_duplicate_probe_notes`: pools whose probes read one account.
 *
 * @public `check --assets` prints these once it answers for harness overlays.
 */
export function sharedProbeNotes(assets: YamlMap, host: Host): string[] {
  const seen: { account: [string, string | YamlMap]; id: string }[] = [];
  const notes: string[] = [];
  for (const pool of poolRows(assets)) {
    const id = pool.get("id");
    const probe = inferProbe(pool, id);
    if (probe === UNPROVEN) deferNow("probe kind needs Python");
    if (probe === undefined) continue;
    const kind = probe.get("kind");
    if (typeof kind !== "string" || strip(kind) === "") continue;
    const account = probeAccount(probe, kind, host);
    const previous = seen.find(
      ({ account: [was, detail] }) => was === account[0] && sameValue(detail, account[1]),
    );
    if (previous === undefined) seen.push({ account, id });
    else if (previous.id !== id)
      notes.push(
        `assets providers ${previous.id} and ${id} share a probe account; use aliases for one pool`,
      );
  }
  return notes;
}
