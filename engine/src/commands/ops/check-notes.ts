// The warnings `check` draws from a host's own preferences: avoided models the catalog does not
// know, and approvals for providers the assets do not list. An approval Python refuses defers.
import { isDeepStrictEqual } from "node:util";

import { preference, pyRepr } from "../../core/entry.ts";
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { PROVIDER_ID } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { catalogModels } from "../../reviewer-selection/catalog.ts";
import { Defer, emergencyEfforts, resolveModel } from "../../reviewer-selection/entry.ts";
import { deferNow } from "../selection/types.ts";
import { stamped } from "./check-followups.ts";

const CAP = 10;
const PRINTABLE = pythonRegex(String.raw`^[ -~]*\Z`);
// The reset labels Python knows without a probe reading; any other window needs one.
const RESET = pythonRegex(
  String.raw`^reset(:([Ww]eekly|seven_day|five_hour|5h|7d|session|daily|1d|monthly))?\Z`,
);
const WHEN = new Map<string, readonly string[]>([
  ["complexity", ["trivial", "standard", "hard", "frontier"]],
  ["risk", ["low", "medium", "high"]],
  ["role", ["implementer", "reviewer", "orchestrator"]],
]);

/** The catalog rules `check` reuses defer by throwing; this command defers its own way. */
export function plainCatalog<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof Defer) deferNow(error.message);
    throw error;
  }
}

/** `_validate_when` accepts it. */
function plainWhen(when: YamlValue): boolean {
  if (!(when instanceof Map)) return false;
  return [...when].every(([key, value]) => {
    if (key === "min_headroom") return typeof value === "number" && value >= 0 && value <= 100;
    const choices = WHEN.get(key);
    return (
      choices !== undefined &&
      Array.isArray(value) &&
      value.length > 0 &&
      value.every((item) => typeof item === "string" && choices.includes(item))
    );
  });
}

/** The target of an `approved_emergency` entry `_parse_approval` accepts without probe readings. */
function approvalTarget(entry: YamlValue): YamlValue | undefined {
  if (!(entry instanceof Map)) return entry;
  const until = entry.get("until");
  const allowed = ["target", "until", "when", ...(until === "next-reset" ? ["backstop"] : [])];
  const timed =
    !entry.has("until") ||
    until === "next-reset" ||
    (typeof until === "string" && RESET.test(until)) ||
    stamped(until ?? null);
  const fine =
    [...entry.keys()].every((key) => allowed.includes(key)) &&
    timed &&
    (!entry.has("when") || plainWhen(entry.get("when") ?? null)) &&
    (!entry.has("backstop") || stamped(entry.get("backstop") ?? null));
  return fine ? entry.get("target") : undefined;
}

/** The providers an approval names with `:*` that the assets do not list, sorted. */
function unlisted(entries: YamlValue, providers: YamlValue, catalog: YamlMap): string[] {
  if (!Array.isArray(entries)) return deferNow("approvals need Python's report");
  if (entries.length === 0) return [];
  const models = new Set(catalogModels(catalog).map((model) => model.get("id")));
  const efforts = emergencyEfforts(catalog);
  const listed = new Set(
    (Array.isArray(providers) ? providers : []).map((row) =>
      row instanceof Map ? row.get("id") : undefined,
    ),
  );
  const missing = new Set<string>();
  for (const entry of entries) {
    const target = approvalTarget(entry);
    if (typeof target !== "string") return deferNow("an approval needs Python's report");
    const pool = target.endsWith(":*") ? target.slice(0, -2) : undefined;
    const at = target.lastIndexOf("@");
    const effort = at > 0 && models.has(target.slice(0, at)) && efforts.has(target.slice(at + 1));
    if (pool !== undefined && PROVIDER_ID.test(pool)) {
      if (!listed.has(pool)) missing.add(pool);
    } else if (!models.has(target) && !effort) return deferNow("an approval names no model");
  }
  return [...missing].toSorted();
}

const capped = (items: string[], full: boolean): string[] =>
  full || items.length <= CAP
    ? items
    : [...items.slice(0, CAP), `… ${String(items.length - CAP)} more (rerun with --full)`];

/** `path` is the assets path as Python prints it. */
export function preferenceWarnings(
  assets: YamlMap,
  catalog: YamlMap,
  path: string,
  full: boolean,
): string[] {
  const preferences = assets.get("preferences");
  if (!(preferences instanceof Map)) return [];
  const models = preferences.get("models");
  const avoid = models instanceof Map ? models.get("avoid") : undefined;
  const entries = (Array.isArray(avoid) ? avoid : []).filter((entry) => typeof entry === "string");
  const avoided = entries.flatMap((entry) => {
    const [model, ambiguous] = resolveModel(catalog, entry);
    if (model !== undefined) return [];
    if (!PRINTABLE.test(path)) deferNow("the assets path needs Python");
    const reason = ambiguous ? "matches multiple catalog models" : "matches no catalog model";
    return [
      `preferences.models.avoid entry ${pyRepr(entry)} ${reason}; ` +
        `correct it to a catalog id or alias in ${path} if unintended`,
    ];
  });
  const missing = unlisted(
    preferences.has("approved_emergency") ? (preferences.get("approved_emergency") ?? null) : [],
    assets.get("providers") ?? [],
    catalog,
  );
  const lines = capped(avoided, full).map((note) => `warning: ${note}`);
  if (missing.length > 0)
    lines.push(
      "warning: approvals reference providers absent from assets: " +
        capped(missing, full).join(", "),
    );
  return lines;
}

const retired = [
  "evidence_store",
  "ledger.layout",
  "ledger.usage_rotate_bytes",
  "ledger.retention_enabled",
  "ledger.retention_days",
  "ledger.session_export_skip_ratio",
  "review.repo_transfers",
  "rebalance",
  "release.notify",
] as const;

// Removing these from the example would change command routing for a new install.
const shippedLegacy = new Set<string>([
  "evidence_store",
  "ledger.usage_rotate_bytes",
  "ledger.session_export_skip_ratio",
  "review.repo_transfers",
]);

/** Called only after the assets pass validation. */
export function retirementWarnings(assets: YamlMap, example: YamlMap): string[] {
  const unchangedExample = isDeepStrictEqual(assets, example);
  return retired
    .filter((key) => preference(assets, key) !== undefined)
    .filter((key) => !unchangedExample || !shippedLegacy.has(key))
    .map(
      (key) =>
        `warning: preferences.${key} is retired, will stop applying. ` +
        `Remove preferences.${key} from the assets YAML and delete any parent mapping it empties.`,
    );
}
