// The warnings `check` draws from a host's own preferences: avoided models the catalog does not
// know, and approvals for providers the assets do not list. An approval Python refuses defers.
import { pyRepr } from "../../core/entry.ts";
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { PROVIDER_ID } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { catalogModels } from "../../reviewer-selection/catalog.ts";
import { Defer, emergencyEfforts, resolveModel } from "../../reviewer-selection/entry.ts";
import { deferNow } from "../selection/types.ts";
import { stamped } from "./check-followups.ts";
import { retirementWarnings } from "./check-prefs.ts";

export {
  availabilityLines,
  availableAssets,
  availablePairs,
  catalogHygiene,
  discoveryDriftLines,
  expandDiscovery,
  readDiscoveryText,
  type DiscoveryDiff,
} from "./check-available.ts";

const CAP = 10;
const PRINTABLE = pythonRegex(String.raw`^[ -~]*\Z`);
const SAFE_PATH = pythonRegex(String.raw`^[a-zA-Z0-9_./-]+\Z`);
export const safeApprovalPath = (path: string): boolean => SAFE_PATH.test(path);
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

function validTier(entry: YamlMap, fast: boolean): boolean {
  return (
    !entry.has("tier") ||
    (fast && (entry.get("tier") === "fast" || entry.get("tier") === "ultrafast"))
  );
}

/** The target of an `approved_emergency` or `approved_fast` entry accepted without probe readings. */
function approvalTarget(entry: YamlValue, fast = false): YamlValue | undefined {
  if (!(entry instanceof Map)) return entry;
  const until = entry.get("until");
  const allowed = [
    "target",
    "until",
    "when",
    ...(fast ? ["tier"] : []),
    ...(until === "next-reset" ? ["backstop"] : []),
  ];
  const timed =
    !entry.has("until") ||
    until === "next-reset" ||
    (typeof until === "string" && RESET.test(until)) ||
    stamped(until ?? null);
  const fine =
    [...entry.keys()].every((key) => allowed.includes(key)) &&
    timed &&
    validTier(entry, fast) &&
    (!entry.has("when") || plainWhen(entry.get("when") ?? null)) &&
    (!entry.has("backstop") || stamped(entry.get("backstop") ?? null));
  return fine ? entry.get("target") : undefined;
}

function validApprovalString(
  entry: string,
  fast: boolean,
  models: Set<YamlValue | undefined>,
  efforts: Set<string | null>,
): boolean {
  if (fast) return PROVIDER_ID.test(entry);
  const at = entry.lastIndexOf("@");
  return (
    models.has(entry) ||
    (at > 0 && models.has(entry.slice(0, at)) && efforts.has(entry.slice(at + 1))) ||
    (entry.endsWith(":*") && PROVIDER_ID.test(entry.slice(0, -2)))
  );
}

/** The providers an approval names with `:*` that the assets do not list, sorted. */
function unlisted(
  entries: YamlValue,
  providers: YamlValue,
  catalog: YamlMap,
  fast = false,
): string[] {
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
    const target = approvalTarget(entry, fast);
    if (typeof target !== "string") return deferNow("an approval needs Python's report");
    const pool = fast ? target : target.endsWith(":*") ? target.slice(0, -2) : undefined;
    if (fast && !PROVIDER_ID.test(target)) deferNow("an approval needs Python's report");
    const at = target.lastIndexOf("@");
    const effort = at > 0 && models.has(target.slice(0, at)) && efforts.has(target.slice(at + 1));
    if (pool !== undefined && PROVIDER_ID.test(pool)) {
      if (!listed.has(pool)) missing.add(pool);
    } else if (!models.has(target) && !effort) return deferNow("an approval names no model");
  }
  return [...missing].toSorted();
}

/** Report simple invalid string targets; complex invalid entries remain with Python. */
export function approvalErrors(assets: YamlMap, catalog: YamlMap): string[] {
  const prefs = assets.get("preferences");
  if (!(prefs instanceof Map)) return [];
  const models = new Set(catalogModels(catalog).map((model) => model.get("id")));
  const efforts = emergencyEfforts(catalog);
  const errors: string[] = [];
  for (const key of ["approved_emergency", "approved_fast"] as const) {
    const entries = prefs.has(key) ? prefs.get(key) : [];
    if (!Array.isArray(entries)) deferNow("approvals need Python's report");
    for (const entry of entries) {
      if (typeof entry !== "string") continue;
      if (!validApprovalString(entry, key === "approved_fast", models, efforts)) {
        if (!PRINTABLE.test(entry) || entry.length > 80)
          deferNow("approval text needs Python's report");
        const expected =
          key === "approved_fast"
            ? "a provider instance ID"
            : "a catalog model-id, model-id@emergency-effort, or provider-id:*";
        errors.push(`assets preferences.${key}: invalid ${pyRepr(entry)} (expected ${expected})`);
      }
    }
  }
  if (errors.length > 0 && (errors.length > 10 || errors.some((error) => error.length > 200)))
    deferNow("approval errors need Python's report");
  if (
    errors.length > 0 &&
    ["approved_emergency", "approved_fast"].some((key) => {
      const entries = prefs.get(key);
      return Array.isArray(entries) && entries.some((entry) => typeof entry !== "string");
    })
  )
    deferNow("approval entries need Python's report");
  return errors;
}

export const capped = (items: string[], full: boolean): string[] =>
  full || items.length <= CAP
    ? items
    : [...items.slice(0, CAP), `… ${String(items.length - CAP)} more (rerun with --full)`];

/** `path` is the assets path as Python prints it. */
export function preferenceWarnings(
  assets: YamlMap,
  catalog: YamlMap,
  path: string,
  full: boolean,
  hygiene: readonly string[] = [],
  groups: readonly string[] = [],
): string[] {
  const preferences = assets.get("preferences");
  if (!(preferences instanceof Map))
    return capped([...groups, ...hygiene], full).map((note) => `warning: ${note}`);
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
  const missing = [
    ...new Set([
      ...unlisted(
        preferences.has("approved_emergency")
          ? (preferences.get("approved_emergency") ?? null)
          : [],
        assets.get("providers") ?? [],
        catalog,
      ),
      ...unlisted(
        preferences.has("approved_fast") ? (preferences.get("approved_fast") ?? null) : [],
        assets.get("providers") ?? [],
        catalog,
        true,
      ),
    ]),
  ].toSorted();
  const lines = capped([...avoided, ...groups, ...hygiene], full).map((note) => `warning: ${note}`);
  if (missing.length > 0)
    lines.push(
      "warning: approvals reference providers absent from assets: " +
        capped(missing, full).join(", "),
    );
  return [...lines, ...retirementWarnings(assets)];
}
