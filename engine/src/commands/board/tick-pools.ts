// What `_fast_default_actions` reads: the native tier pools (`_native_tier_pools`, `infer_probe`),
// their homes (`probe_account_home`) and the tier each settings file sets. It prints or acts only on
// a fast tier. A simple root Codex assignment or Claude fastMode can also yield a correction.
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";

import { preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { inferProbe, UNPROVEN } from "../../host/quirks.ts";
import { PROVIDER_ID } from "../../host/text.ts";
import type { AssetsView } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { shellQuote, shown } from "../../supervision/text.ts";
import { deferNow } from "../selection/types.ts";

type PoolView = Pick<AssetsView, "raw" | "canonicalProvider">;
export type Source = "codex" | "claude";
// The probe key, variable, default home and settings file of each source.
const HOMES = {
  codex: ["codex_home", "CODEX_HOME", "~/.codex", "config.toml"],
  claude: ["config_dir", "CLAUDE_CONFIG_DIR", "~/.claude", "settings.json"],
} as const;
const MAX = 1 << 20;
// Every Codex line that may name a tier must assign one the pool keeps standard: then the root and
// every profile Python could select read as standard, or the file fails to parse and Python skips it.
const TIER_WORDS = pythonRegex(String.raw`service_tier|\\[uU]`);
const TIER_LINE = pythonRegex(
  String.raw`^[ \t]*service_tier[ \t]*=[ \t]*(?:"([A-Za-z0-9_-]+)"|'([A-Za-z0-9_-]+)')[ \t]*(?:#.*)?\r?\Z`,
);

/** `infer_probe`: the probe Python reads for a pool, or undefined where it reads none. */
export function probeOf(pool: YamlMap, id: string): YamlMap | undefined {
  const probe = inferProbe(pool, id);
  if (probe === UNPROVEN) deferNow("probe kind needs Python");
  return probe;
}

/** `os.path.expanduser` of the caller's own home. */
function expanded(path: string, vars: NodeJS.ProcessEnv): string {
  if (!path.startsWith("~")) return path;
  const home = vars.HOME;
  if (!(path === "~" || path.startsWith("~/")) || home === undefined || !home.startsWith("/"))
    return deferNow("tier settings path needs Python");
  // `resolve` drops the slashes `expanduser` strips from the home.
  return home + path.slice(1);
}

/** `_native_tier_pools`: each pool's ID and probe. */
export function nativePools(view: PoolView | undefined, source: Source): [string, YamlMap][] {
  const pools: [string, YamlMap][] = [];
  const providers = view?.raw.get("providers");
  // `openAssets` admits only mappings with a string ID.
  for (const pool of Array.isArray(providers) ? providers : []) {
    const id = pool instanceof Map ? pool.get("id") : undefined;
    if (!(pool instanceof Map) || typeof id !== "string") continue;
    const probe = probeOf(pool, id);
    if (probe?.get("kind") === source) pools.push([id, probe]);
  }
  if (pools.length === 0) pools.push([source, new Map()]);
  return pools;
}

/**
 * The settings file of every pool `_native_tier_pools` gives for `source`, by pool ID. Python weighs
 * each tier read under the pool's canonical ID, so an alias it cannot resolve defers here.
 */
export function settingsFiles(
  view: PoolView | undefined,
  source: Source,
  cwd: string,
  vars: NodeJS.ProcessEnv,
  settingsPath = (home: string, file: string) => resolve(cwd, expanded(home, vars), file),
): [string, string][] {
  const [key, variable, fallback, file] = HOMES[source];
  return nativePools(view, source).map(([id, probe]) => {
    view?.canonicalProvider(id);
    const own = probe.get(key);
    const set = vars[variable];
    const home =
      typeof own === "string" && own !== ""
        ? own
        : set !== undefined && set !== ""
          ? set
          : fallback;
    return [id, settingsPath(home, file)];
  });
}

/** The file's bytes, or undefined where Python's `open` fails and it skips the file. */
export function opened(path: string, strict = false): Buffer | undefined {
  const read = <T>(step: () => T): T | undefined => {
    try {
      return step();
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        (!strict || error.code === "ENOENT" || error.code === "ENOTDIR")
      )
        return undefined;
      throw error;
    }
  };
  const info = read(() => statSync(path, { bigint: true }));
  // A folder fails to open; a FIFO would block Python's read.
  if (info === undefined || info.isDirectory()) return undefined;
  if (!info.isFile() || info.size > BigInt(MAX)) deferNow("tier settings file needs Python");
  const fd = read(() => openSync(path, constants.O_RDONLY | constants.O_NONBLOCK));
  if (fd === undefined) return strict ? deferNow("tier settings changed during probe") : undefined;
  try {
    const same = (stat: typeof info) =>
      stat.isFile() &&
      stat.dev === info.dev &&
      stat.ino === info.ino &&
      stat.size === info.size &&
      stat.mtimeNs === info.mtimeNs;
    if (!same(fstatSync(fd, { bigint: true }))) deferNow("tier settings changed during probe");
    const bytes = Buffer.alloc(Number(info.size) + 1);
    const count = read(() => readSync(fd, bytes, 0, bytes.length, null));
    if (count === undefined) return undefined;
    if (count !== Number(info.size) || !same(fstatSync(fd, { bigint: true })))
      deferNow("tier settings changed during probe");
    return bytes.subarray(0, count);
  } finally {
    closeSync(fd);
  }
}

const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const COMMENT = pythonRegex(String.raw`^[ \t]*(?:#[\x20-\x7e\t]*)?\r?\Z`);

type Kept = (pool: string, tier: string, source: Source) => boolean | undefined;
export type TierChanges = { notes: string[]; actions: string[] };

function codexTier(bytes: Buffer, kept: (tier: string) => boolean | undefined): string | undefined {
  const lines = bytes.toString("latin1").split("\n");
  let fast: string | undefined;
  for (const line of lines) {
    if (!TIER_WORDS.test(line)) continue;
    const match = TIER_LINE.exec(line);
    const tier = match?.[1] ?? match?.[2];
    if (tier === undefined) deferNow("fast tier settings need Python");
    const standard = kept(tier);
    if (standard === undefined) deferNow("fast tier settings need Python");
    if (!standard) fast = tier;
  }
  // Prove that tomllib and the older line reader see the same single root assignment.
  // Other TOML forms may be invalid, shadow the tier with a profile or put it in a string.
  if (
    fast !== undefined &&
    (lines.filter((line) => !COMMENT.test(line)).length !== 1 ||
      !PRINTABLE.test(
        bytes
          .toString("latin1")
          .replaceAll("\t", " ")
          .replaceAll("\r\n", "\n")
          .replaceAll("\n", ""),
      ))
  )
    deferNow("fast tier settings need Python");
  return fast;
}

function settingsTier(
  path: string,
  source: Source,
  kept: (tier: string) => boolean | undefined,
): string | undefined {
  const bytes = opened(path);
  if (bytes === undefined) return undefined;
  if (source === "codex") return codexTier(bytes, kept);
  let settings: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    settings = JSON.parse(text);
  } catch {
    return deferNow("fast tier settings need Python");
  }
  if (!(settings instanceof Object) || Reflect.get(settings, "fastMode") !== true) return undefined;
  const standard = kept("fast");
  if (standard === undefined) deferNow("fast tier settings need Python");
  return standard ? undefined : "fast";
}

const grantedTier = (tier: string): number =>
  tier === "ultrafast" ? 2 : tier === "fast" || tier === "priority" ? 1 : 0;

function configuredFast(view: AssetsView | undefined, pool: string): boolean {
  const providers = view?.raw.get("providers");
  return (
    Array.isArray(providers) &&
    providers.some((row) => {
      const key = row instanceof Map ? row.get("id") : undefined;
      return (
        row instanceof Map &&
        typeof key === "string" &&
        key.toLowerCase() === pool.toLowerCase() &&
        row.get("service_tier") === "fast"
      );
    })
  );
}

function staticGrant(item: unknown): number {
  if (!(item instanceof Map)) return 1;
  if (item.has("when") || item.has("until"))
    return deferNow("conditional or expiring fast tier settings need Python");
  if ([...item.keys()].some((key) => key !== "target" && key !== "tier")) return 0;
  const mode: unknown = item.has("tier") ? item.get("tier") : "fast";
  return mode === "fast" || mode === "ultrafast" ? grantedTier(mode) : 0;
}

function approvedDefault(view: AssetsView | undefined, id: string, tier: string): boolean {
  const grants = view === undefined ? undefined : preference(view.raw, "approved_fast");
  const pool = view?.canonicalProvider(id) ?? id;
  const matches = (value: string) => (view?.canonicalProvider(value) ?? value) === pool;
  let grant = configuredFast(view, pool) ? 1 : 0;
  for (const item of Array.isArray(grants) ? grants : []) {
    const target = item instanceof Map ? item.get("target") : item;
    if (typeof target !== "string" || !PROVIDER_ID.test(target) || !matches(target)) continue;
    grant = Math.max(grant, staticGrant(item));
  }
  const needed = grantedTier(tier.toLowerCase());
  return needed > 0 && needed <= grant;
}

function defaultChange(
  changes: TierChanges,
  view: AssetsView | undefined,
  id: string,
  path: string,
  source: Source,
  tier: string,
): void {
  if (!PRINTABLE.test(path) || !PRINTABLE.test(id)) deferNow("fast tier settings need Python");
  const label = shown(id, 70);
  const quoted = shellQuote(path);
  const location = quoted.length > 140 ? `<${basename(path)} for ${label}>` : quoted;
  if (approvedDefault(view, id, tier)) {
    changes.notes.push(
      `note: ${location} sets ${shown(tier, 48)} globally; apply fast per dispatch instead`,
    );
  } else {
    const setting = source === "codex" ? "service_tier to default" : "fastMode to false";
    changes.actions.push(`restore ${location} ${setting} (unapproved fast tier for ${label})`);
  }
}

export function readTierSettings(
  view: AssetsView | undefined,
  cwd: string,
  vars: NodeJS.ProcessEnv,
  kept: Kept,
): TierChanges {
  const changes: TierChanges = { notes: [], actions: [] };
  for (const source of ["codex", "claude"] as const)
    for (const [id, path] of settingsFiles(view, source, cwd, vars)) {
      const tier = settingsTier(path, source, (value) => kept(id, value, source));
      if (tier !== undefined) defaultChange(changes, view, id, path, source, tier);
    }
  return changes;
}
