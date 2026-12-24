// What `_fast_default_actions` reads: the native tier pools (`_native_tier_pools`, `infer_probe`),
// their homes (`probe_account_home`) and the tier each settings file sets. It prints or acts only on
// a fast tier, so a file that sets none, or only a standard one, answers; anything else defers.
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

import type { YamlMap } from "../../core/yaml.ts";
import type { AssetsView } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { truthy } from "../../reviewer-selection/catalog.ts";
import { deferNow } from "../selection/types.ts";

type Source = "codex" | "claude";
// The probe key, variable, default home and settings file of each source.
const HOMES = {
  codex: ["codex_home", "CODEX_HOME", "~/.codex", "config.toml"],
  claude: ["config_dir", "CLAUDE_CONFIG_DIR", "~/.claude", "settings.json"],
} as const;
const NATIVE = new Set(["antigravity", "claude", "codex"]);
const MAX = 1 << 20;
// Every Codex line that may name a tier must assign one the pool keeps standard: then the root and
// every profile Python could select read as standard, or the file fails to parse and Python skips it.
const TIER_WORDS = pythonRegex(String.raw`service_tier|\\[uU]`);
const TIER_LINE = pythonRegex(
  String.raw`^[ \t]*service_tier[ \t]*=[ \t]*(?:"([A-Za-z0-9_-]+)"|'([A-Za-z0-9_-]+)')[ \t]*(?:#.*)?\r?\Z`,
);

/** `infer_probe`: the probe Python reads for a pool, or undefined where it reads none. */
export function probeOf(pool: YamlMap, id: string): YamlMap | undefined {
  if (pool.get("policy") === "avoid") return undefined;
  const probe = pool.get("probe");
  if (probe instanceof Map && truthy(probe.get("kind"))) {
    const named = probe.get("kind");
    // `_provider_quirk` looks the kind up as a dict key, which a list or a mapping cannot be.
    if (Array.isArray(named) || named instanceof Map) deferNow("probe kind needs Python");
    return probe;
  }
  // `group_policy` reads a policy that is not a string as avoid, and no group can lift it.
  if (
    truthy(pool.get("pay_per_use")) ||
    (pool.has("policy") && typeof pool.get("policy") !== "string")
  )
    return undefined;
  const kind = id.toLowerCase();
  return NATIVE.has(kind) ? new Map([["kind", kind]]) : undefined;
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
export function nativePools(view: AssetsView | undefined, source: Source): [string, YamlMap][] {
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
function settingsFiles(
  view: AssetsView | undefined,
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
function opened(path: string): Buffer | undefined {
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

/** Whether Python would read a fast tier from `path` (`_configured_codex_tier`, `fastMode`). */
function requireStandardFile(path: string, source: Source, kept: (tier: string) => boolean): void {
  const bytes = opened(path);
  if (bytes === undefined) return;
  if (source === "codex") {
    for (const line of bytes.toString("latin1").split("\n")) {
      if (!TIER_WORDS.test(line)) continue;
      const tier = TIER_LINE.exec(line);
      if (tier === null || !kept(tier[1] ?? tier[2] ?? ""))
        deferNow("fast tier settings need Python");
    }
    return;
  }
  let settings: unknown;
  try {
    settings = JSON.parse(bytes.toString("utf8"));
  } catch {
    return deferNow("fast tier settings need Python");
  }
  // A list holds no `fastMode`, as `_map` reads it.
  if (settings instanceof Object && Reflect.get(settings, "fastMode") === true)
    deferNow("fast tier settings need Python");
}

/** `_fast_provider_defaults` yields nothing: each tier a native pool's settings file sets is one
 * `kept` proves standard for that pool. */
export function requireStandardSettings(
  view: AssetsView | undefined,
  cwd: string,
  vars: NodeJS.ProcessEnv,
  kept: (pool: string, tier: string) => boolean,
): void {
  for (const source of ["codex", "claude"] as const)
    for (const [id, path] of settingsFiles(view, source, cwd, vars))
      requireStandardFile(path, source, (tier) => kept(id, tier));
}
