// What `_fast_default_actions` reads: the native tier pools (`_native_tier_pools`, `infer_probe`),
// their homes (`probe_account_home`) and the tier each settings file sets. It prints or acts only on
// a fast tier. A simple root Codex assignment or Claude fastMode can also yield a correction.
import { readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";

import type { YamlMap } from "../../core/yaml.ts";
import { inferProbe, UNPROVEN } from "../../host/quirks.ts";
import type { AssetsView } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { shellQuote, shown } from "../../supervision/text.ts";
import { deferNow } from "../selection/types.ts";
import { approvedFast } from "./tick-grants.ts";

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
    return [id, resolve(cwd, expanded(home, vars), file)];
  });
}

/** The file's bytes, or undefined where Python's `open` fails and it skips the file. */
export function opened(path: string): Buffer | undefined {
  const read = <T>(step: () => T): T | undefined => {
    try {
      return step();
    } catch (error) {
      if (error instanceof Error && "code" in error) return undefined;
      throw error;
    }
  };
  const info = read(() => statSync(path));
  // A folder fails to open; a FIFO would block Python's read.
  if (info === undefined || info.isDirectory()) return undefined;
  if (!info.isFile() || info.size > MAX) deferNow("tier settings file needs Python");
  return read(() => readFileSync(path));
}

const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const COMMENT = pythonRegex(String.raw`^[ \t]*(?:#[\x20-\x7e\t]*)?\r?\Z`);

type Kept = (pool: string, tier: string, source: Source) => boolean | undefined;
export type TierChanges = {
  notes: string[];
  actions: string[];
  runNotes?: string[];
  record?: () => string | undefined;
};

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

function defaultChange(
  changes: TierChanges,
  view: AssetsView | undefined,
  id: string,
  path: string,
  source: Source,
  tier: string,
  now: string,
): void {
  if (!PRINTABLE.test(path) || !PRINTABLE.test(id)) deferNow("fast tier settings need Python");
  const label = shown(id, 70);
  const quoted = shellQuote(path);
  const location = quoted.length > 140 ? `<${basename(path)} for ${label}>` : quoted;
  const grant = approvedFast(view, id, tier, now);
  const { expiry } = grant;
  if (grant.now) {
    const until =
      expiry === undefined || grant.timeless ? "" : `; approval ${label} expires ${expiry}`;
    changes.notes.push(
      `note: ${location} sets ${shown(tier, 48)} globally${until}; apply fast per dispatch instead`,
    );
  } else {
    const setting = source === "codex" ? "service_tier to default" : "fastMode to false";
    const why =
      expiry === undefined
        ? `unapproved fast tier for ${label}`
        : `approval for ${label} expired at ${expiry}`;
    changes.actions.push(`restore ${location} ${setting} (${why})`);
  }
}

export function readTierSettings(
  view: AssetsView | undefined,
  cwd: string,
  vars: NodeJS.ProcessEnv,
  kept: Kept,
  now: string,
): TierChanges {
  const changes: TierChanges = { notes: [], actions: [] };
  for (const source of ["codex", "claude"] as const)
    for (const [id, path] of settingsFiles(view, source, cwd, vars)) {
      const tier = settingsTier(path, source, (value) => kept(id, value, source));
      if (tier !== undefined) defaultChange(changes, view, id, path, source, tier, now);
    }
  return changes;
}
