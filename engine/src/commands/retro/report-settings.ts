// What the `retro-check` report takes from assets.yaml and the checkout's policy: the settings Python
// validates before it reads the ledger. Whatever it would refuse, repair or warn about defers.
import { deferNow } from "../../commands-retro/types.ts";
import { parseYaml, preferenceNumber, type YamlMap } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { PyFloat } from "../landing/forge/py-json.ts";
import { requireDailyDefaults } from "../ledger/audit.ts";
import type { LogAssets } from "../ledger/log-assets.ts";
import type { Where } from "../ledger/log-repo.ts";
import { storeCouldAct } from "../review/evidence-store.ts";
import { forgeRepo } from "./route.ts";
import { CHECKS, configWith, projectPolicy, retroOptions, type Config } from "./start-config.ts";

export type ReportConfig = Config & { gate_manual_clear_ratio: number; gate_min_resolved: number };

/** Text `parse_assets_yaml` has a diagnostic for, beyond the repeated keys the parser reports. */
const ODD_LAYOUT = pythonRegex(
  String.raw`^ *(?:\t|:|[{&!]|(?:- +)+[&!])|[\v\f\x1c-\x1e\x85\u2028\u2029]|\r(?!\n)`,
  "m",
);
/** The parser reads `3.0` as 3, which Python keeps a float and refuses as a count. */
const FLOAT_COUNT = pythonRegex(
  String.raw`(?:gate_min_resolved|max_groups_per_day|reservation_hours)["']?\s*:\s*[-+]?[0-9]+\.`,
);
const MISPLACED = pythonRegex(String.raw`^(?:retros?|cap_exempt_severity|preference)\Z|^retro\.`);
/** The `retro.` keys of `PREFERENCE_KEYS`; a policy may have others. */
const KEYS = (
  "advise_on_land advise_on_item_done closed_dedup_days upstream_new_cap_per_day default_lane " +
  "upstream_auto gate_manual_clear_ratio gate_min_resolved bypass_severity cap_exempt_severity " +
  "max_groups_per_day min_gap_hours reservation_hours"
).split(" ");
/** The first of them, which Python registers and does not validate here. */
const UNCHECKED = KEYS.slice(0, 4);
const VALID: typeof CHECKS = {
  ...CHECKS,
  default_lane: (value) => ["direct", "reviewed-pr", "owner-decision"].includes(value as string),
  upstream_auto: (value) =>
    Array.isArray(value) &&
    value.every((repo) => typeof repo === "string" && forgeRepo(repo) !== undefined),
};

/** `report_retro_cap_preferences` finds nothing to repair. */
export function requirePlainRetro({ assets, text }: LogAssets): void {
  if (assets.has("harnesses")) deferNow("harness overlays need Python");
  if (ODD_LAYOUT.test(text) || FLOAT_COUNT.test(text)) deferNow("assets need Python to read");
  parseYaml(text, { discarded: () => deferNow("assets need Python to read") });
  const none: YamlMap = new Map();
  const preferences = assets.get("preferences") ?? none;
  if (!(preferences instanceof Map)) return deferNow("preferences need Python");
  const names = [...assets.keys(), ...[...preferences.keys()].filter((key) => key !== "retro")];
  if (names.some((key) => MISPLACED.test(key))) deferNow("misplaced retro settings need Python");
  const retro = preferences.get("retro") ?? none;
  if (!(retro instanceof Map)) return deferNow("retro settings need Python");
  for (const [key, value] of retro)
    if (!KEYS.includes(key) || (!UNCHECKED.includes(key) && VALID[key]?.(value) !== true))
      deferNow("a retro setting needs Python");
}

/** `_retro_options` for the report, once the settings and the policy need no word from Python. */
export function reportConfig(
  where: Where,
  assets: LogAssets,
  repo: string,
  explicit: boolean,
): ReportConfig {
  requireDailyDefaults(assets.assets);
  const policy = projectPolicy(where, assets, repo, explicit);
  // Its daily thresholds change what the audit reports.
  if (policy?.fields.has("Ledger") === true) deferNow("daily thresholds need Python");
  const options = retroOptions(policy);
  if (storeCouldAct(assets.assets, where.env.PATH)) deferNow("the evidence store may act");
  const ratio = options.get("gate_manual_clear_ratio");
  const resolved = options.get("gate_min_resolved");
  const own = ratio instanceof PyFloat ? ratio.value : ratio;
  const setting = (key: string, fallback: number): number =>
    preferenceNumber(assets.assets, `retro.${key}`, fallback);
  return {
    ...configWith(assets, () => options),
    gate_manual_clear_ratio:
      typeof own === "number" ? own : setting("gate_manual_clear_ratio", 0.3),
    gate_min_resolved: typeof resolved === "number" ? resolved : setting("gate_min_resolved", 3),
  };
}
