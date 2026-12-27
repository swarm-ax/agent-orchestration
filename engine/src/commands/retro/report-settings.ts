// What the `retro-check` report takes from assets.yaml and the checkout's policy: the settings Python
// validates before it reads the ledger. Whatever it would refuse, repair or warn about defers.
import { existsSync } from "node:fs";

import { deferNow } from "../../commands-retro/types.ts";
import { parseYaml, preferenceNumber, type YamlMap } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { PyFloat } from "../landing/forge/py-json.ts";
import { requireDailyDefaults } from "../ledger/audit.ts";
import type { LogAssets } from "../ledger/log-assets.ts";
import type { Where } from "../ledger/log-repo.ts";
import { forgeRepo } from "./route.ts";
import { CHECKS, configWith, projectPolicy, retroOptions, type Config } from "./start-config.ts";

export type ReportConfig = Config & { gate_manual_clear_ratio: number; gate_min_resolved: number };

/** Text `parse_assets_yaml` has a diagnostic for, beyond the repeated keys the parser reports. */
const ODD_LAYOUT = pythonRegex(
  String.raw`^ *(?:\t|:|[{&!]|(?:- +)+[&!])|[\v\f\x1c-\x1e\x85\u2028\u2029]|\r(?!\n)`,
  "m",
);
/** A file whose only content is `{}`, which has none. */
const EMPTY = pythonRegex(String.raw`^(?:(?:#[^\n]*|---)?\n)*\{\}[ \t]*(?:#[^\n]*)?\n*\Z`);
/** The parser reads `3.0` as 3, which Python keeps a float and refuses as a count. */
const FLOAT_COUNT = pythonRegex(
  String.raw`(?:gate_min_resolved|max_groups_per_day|reservation_hours)["']?\s*:\s*[-+]?[0-9]+\.`,
);
const TOP = new Set("version updated preferences providers harnesses followups".split(" "));
const MISPLACED = pythonRegex(String.raw`^(?:retros?|cap_exempt_severity|preference)\Z|^retro\.`);
/** Settings Python registers and does not validate here. */
const UNCHECKED =
  "advise_on_land advise_on_item_done closed_dedup_days upstream_new_cap_per_day".split(" ");
const VALID: typeof CHECKS = {
  ...CHECKS,
  // Only a policy may set it.
  hold_dedupe_minutes: () => false,
  default_lane: (value) => ["direct", "reviewed-pr", "owner-decision"].some((x) => x === value),
  upstream_auto: (value) =>
    Array.isArray(value) &&
    value.every((repo) => typeof repo === "string" && forgeRepo(repo) !== undefined),
};

/** `report_retro_cap_preferences` finds nothing to repair. */
export function requirePlainRetro({ assets, text }: LogAssets): void {
  const overlays = assets.get("harnesses");
  // Beside an empty section, Python wants no harness among the other keys.
  if (overlays instanceof Map && (overlays.size > 0 || [...assets.keys()].some((k) => !TOP.has(k))))
    deferNow("harness overlays need Python");
  if ((ODD_LAYOUT.test(text) && !EMPTY.test(text)) || FLOAT_COUNT.test(text))
    deferNow("assets need Python to read");
  parseYaml(text, { discarded: () => deferNow("assets need Python to read") });
  const none: YamlMap = new Map();
  const preferences = assets.get("preferences") ?? none;
  if (!(preferences instanceof Map)) return deferNow("preferences need Python");
  const names = [...assets.keys(), ...[...preferences.keys()].filter((key) => key !== "retro")];
  if (names.some((key) => MISPLACED.test(key))) deferNow("misplaced retro settings need Python");
  const retro = preferences.get("retro") ?? none;
  if (!(retro instanceof Map)) return deferNow("retro settings need Python");
  for (const key of retro.keys()) {
    const valid = Object.hasOwn(VALID, key) && VALID[key]?.(retro.get(key)) === true;
    if (!valid && !UNCHECKED.includes(key)) deferNow("a retro setting needs Python");
  }
}

/**
 * A zone by its place: Node reads a POSIX rule, a path and some old names in its own way. Havana's
 * rules changed in tzdata 2026f, so Node and the host may count its days apart.
 */
const PLACE = pythonRegex(String.raw`^(?!America/Havana\Z)[A-Z][A-Za-z]+/[A-Za-z0-9_+/-]+\Z`);
/** Whether Python and Node read `TZ` alike; Python counts in UTC without the zone's file. */
const sharedZone = (name = "UTC"): boolean =>
  name === "UTC" || (PLACE.test(name) && existsSync(`/usr/share/zoneinfo/${name}`));

/** `_retro_options` for the report, once the settings and the policy need no word from Python. */
export function reportConfig(
  where: Where,
  assets: LogAssets,
  repo: string,
  explicit: boolean,
): ReportConfig {
  requireDailyDefaults(assets.assets);
  if (!sharedZone(where.env.TZ)) deferNow("TZ needs Python's zone rules");
  const policy = projectPolicy(where, assets, repo, explicit);
  // Its daily thresholds change what the audit reports.
  if (policy?.fields.has("Ledger") === true) deferNow("daily thresholds need Python");
  const options = retroOptions(policy);
  const setting = (key: string, fallback: number): number => {
    const own = options.get(key);
    if (own instanceof PyFloat) return own.value;
    if (typeof own === "number") return own;
    return preferenceNumber(assets.assets, `retro.${key}`, fallback);
  };
  return {
    ...configWith(assets, () => options),
    gate_manual_clear_ratio: setting("gate_manual_clear_ratio", 0.3),
    gate_min_resolved: setting("gate_min_resolved", 3),
  };
}
