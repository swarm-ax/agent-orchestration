// `preferences.fleet.*`: the fleet supervisor that runs the local tick over several plans dirs
// (#615). Defaults and overrides in assets.yaml:
//   fleet.supervisor                   off; on lets the supervisor run (it is advisory only)
//   fleet.supervisor_plans_dirs        [<assets dir>/plans]; up to 64 absolute or ~/ paths under home
//   fleet.exception_digest_top_k       20; an integer from 1 to 50
//   fleet.exception_digest_max_tokens  4000; an integer from 500 to 4000, so it can only be lowered
// Kill switches: AO_FLEET_SUPERVISOR=off (or on) overrides fleet.supervisor, and any other non-empty
// value is an error naming its repair; AO_SUPERVISION=0 turns all supervision off. The other keys
// take effect only while the supervisor is on. A bad value keeps its default with a repair note,
// and `orch.py check` enforces the same bounds, except that it accepts a ~/ path leaving home.
import { dirname, join, relative, resolve } from "node:path";

import { preference } from "../core/assets.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";

export interface FleetSettings {
  enabled: boolean;
  plansDirs: string[];
  topK: number;
  maxTokens: number;
  /** Setting problems to show, each with the value used instead. */
  notes: string[];
}

const MAX_DIRS = 64;
// Python `str.isprintable()`, as `_workspace_root` checks paths.
const PRINTABLE = pythonRegex(String.raw`^(?:[^\p{C}\p{Z}]| )*\Z`, "u");

/** The repair for an AO_FLEET_SUPERVISOR other than on, off or empty, checked before any read. */
export function switchError(env: Env): string | undefined {
  const forced = env.AO_FLEET_SUPERVISOR ?? "";
  return ["", "on", "off"].includes(forced) ? undefined : "set AO_FLEET_SUPERVISOR to on or off";
}

function enabled(value: YamlValue | undefined, env: Env, notes: string[]): boolean {
  const forced = env.AO_FLEET_SUPERVISOR;
  if (env.AO_SUPERVISION === "0") return false;
  if (forced === "on" || forced === "off") return forced === "on";
  if (value === undefined || value === null || value === "off") return false;
  if (value === "on") return true;
  notes.push("set preferences.fleet.supervisor to on or off; using off");
  return false;
}

/**
 * An absolute or `~/` path, resolved; undefined for anything else (`~` alone, `~user/`). A `~/`
 * path starts under home, even with extra slashes, and must stay there once `..` is resolved; a
 * dir outside home is listed as an absolute path.
 */
function expand(entry: YamlValue, home: string): string | undefined {
  if (typeof entry !== "string" || !PRINTABLE.test(entry)) return undefined;
  if (entry.startsWith("/")) return resolve(entry);
  if (!entry.startsWith("~/")) return undefined;
  const dir = resolve(join(home, entry.slice(2)));
  return `${relative(resolve(home), dir)}/`.startsWith("../") ? undefined : dir;
}

function plansDirs(value: YamlValue | undefined, fallback: string, home: string, notes: string[]) {
  if (value === undefined || value === null) return [fallback];
  if (!Array.isArray(value) || value.length === 0) {
    const repair = "a non-empty list of absolute or ~/ paths";
    notes.push(`set preferences.fleet.supervisor_plans_dirs to ${repair}; using ${fallback}`);
    return [fallback];
  }
  const dirs = new Set<string>();
  value.forEach((entry, index) => {
    const dir = expand(entry, home);
    if (dir !== undefined) dirs.add(dir);
    else
      notes.push(
        `skipped preferences.fleet.supervisor_plans_dirs[${index}]: use an absolute path or a ~/ path under home`,
      );
  });
  if (dirs.size > MAX_DIRS)
    notes.push(
      `supervising the first ${MAX_DIRS} of ${dirs.size} preferences.fleet.supervisor_plans_dirs; remove the rest`,
    );
  return dirs.size === 0 ? [fallback] : [...dirs].slice(0, MAX_DIRS);
}

function bounded(
  assets: YamlMap,
  key: string,
  fallback: number,
  max: number,
  min: number,
  notes: string[],
) {
  const value = preference(assets, key) ?? fallback;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max)
    return value;
  notes.push(`set preferences.${key} to an integer from ${min} to ${max}; using ${fallback}`);
  return fallback;
}

type Env = Readonly<Record<string, string | undefined>>;

/** The fleet settings, or the repair for an invalid AO_FLEET_SUPERVISOR. */
export function fleetSettings(
  assets: YamlMap,
  assetsFile: string,
  env: Env,
  home: string,
): FleetSettings | { error: string } {
  const bad = switchError(env);
  if (bad !== undefined) return { error: bad };
  const notes: string[] = [];
  const on = enabled(preference(assets, "fleet.supervisor"), env, notes);
  const fallback = join(dirname(assetsFile), "plans");
  const dirs = plansDirs(preference(assets, "fleet.supervisor_plans_dirs"), fallback, home, notes);
  return {
    enabled: on,
    plansDirs: dirs,
    topK: bounded(assets, "fleet.exception_digest_top_k", 20, 50, 1, notes),
    maxTokens: bounded(assets, "fleet.exception_digest_max_tokens", 4000, 4000, 500, notes),
    notes,
  };
}
