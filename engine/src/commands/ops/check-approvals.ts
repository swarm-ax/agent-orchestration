import { preference, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { PROVIDER_ID } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { catalogModels } from "../../reviewer-selection/catalog.ts";
import { emergencyEfforts } from "../../reviewer-selection/entry.ts";
import { shellQuote } from "../../supervision/text.ts";
import { deferNow } from "../selection/types.ts";
import { stamped } from "./check-followups.ts";
import { reprYaml } from "./check-provider-report.ts";

const KEYS = ["approved_emergency", "approved_fast"] as const;
const RESET = pythonRegex(String.raw`^reset(?::[A-Za-z0-9][A-Za-z0-9_-]*)?\Z`);
const KNOWN_WINDOW = pythonRegex(
  String.raw`^reset(:([Ww]eekly|seven_day|five_hour|5h|7d|session|daily|1d|monthly))?\Z`,
);
const PRINTABLE_PATH = pythonRegex(String.raw`^[ -~]*\Z`);
const ISO_DATE = pythonRegex(String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}\Z`);
const ISO_YEAR = pythonRegex("^[0-9]{4}");
const WHEN = new Map<string, readonly string[]>([
  ["complexity", ["trivial", "standard", "hard", "frontier"]],
  ["risk", ["low", "medium", "high"]],
  ["role", ["implementer", "reviewer", "orchestrator"]],
]);

function validPercent(value: YamlValue | undefined): value is number {
  return typeof value === "number" && value >= 0 && value <= 100;
}

function conditionError(when: YamlValue): string | undefined {
  if (!(when instanceof Map)) return `when: expected a map, got ${reprYaml(when)}`;
  for (const key of when.keys()) {
    const value = when.get(key) ?? null;
    const field = `when.${key}`;
    if (key === "min_headroom") {
      if (!validPercent(value))
        return `${field}: expected a percent from 0 to 100, got ${reprYaml(value)}`;
      continue;
    }
    const choices = WHEN.get(key);
    if (choices === undefined) return `${field}: unknown condition with value ${reprYaml(value)}`;
    if (!Array.isArray(value)) return `${field}: expected a list, got ${reprYaml(value)}`;
    if (value.length === 0) return `${field}: empty list`;
    for (const item of value)
      if (typeof item !== "string" || !choices.includes(item))
        return `${field}: invalid value ${reprYaml(item)}; expected ${choices.join("|")}`;
  }
  return undefined;
}

function timestampError(value: YamlValue, field: string): string | undefined {
  if (stamped(value)) return undefined;
  // Python accepts additional ISO forms, including basic dates and week dates.
  if (typeof value === "string" && ISO_YEAR.test(value) && !ISO_DATE.test(value))
    return deferNow("approval timestamp needs Python's report");
  return `${field} must be an ISO 8601 timestamp with offset`;
}

function entryError(entry: YamlMap, fast: boolean): string | undefined {
  if (entry.has("when")) {
    const error = conditionError(entry.get("when") ?? null);
    if (error !== undefined) return error;
  }
  const allowed = new Set(["target", "until", "when"]);
  if (fast) {
    allowed.add("tier");
    const tier = entry.get("tier");
    if (tier !== undefined && tier !== "fast" && tier !== "ultrafast")
      return "tier must be fast or ultrafast";
  }
  const until = entry.get("until");
  if (until === "next-reset") {
    allowed.add("backstop");
    if (entry.has("bound")) deferNow("bound approval needs Python's report");
    if (entry.has("backstop")) {
      const error = timestampError(entry.get("backstop") ?? null, "backstop");
      if (error !== undefined) return error;
    }
  } else if (until !== undefined && !(typeof until === "string" && RESET.test(until))) {
    const error = timestampError(until, "until");
    if (error !== undefined) return error;
  }
  const extra = [...entry.keys()].filter((key) => !allowed.has(key)).toSorted();
  return extra.length === 0 ? undefined : `unknown field(s) ${extra.join(", ")}`;
}

function targetProvider(
  target: YamlValue | undefined,
  fast: boolean,
  models: ReadonlySet<YamlValue | undefined>,
  efforts: ReadonlySet<string | null>,
): { provider?: string; error?: string } {
  if (typeof target !== "string") return { error: "expected a string target" };
  if (fast)
    return PROVIDER_ID.test(target)
      ? { provider: target }
      : { error: "expected a provider instance ID" };
  const at = target.lastIndexOf("@");
  if (target.endsWith(":*") && PROVIDER_ID.test(target.slice(0, -2)))
    return { provider: target.slice(0, -2) };
  if (
    models.has(target) ||
    (at > 0 && models.has(target.slice(0, at)) && efforts.has(target.slice(at + 1)))
  )
    return {};
  return { error: "expected a catalog model-id, model-id@emergency-effort, or provider-id:*" };
}

export function approvalReport(
  assets: YamlMap,
  catalog: YamlMap,
): { errors: string[]; missing: string[] } {
  const errors: string[] = [];
  const missing = new Set<string>();
  const margin = preference(assets, "approvals.reset_drop_margin");
  if (margin !== undefined && (!validPercent(margin) || margin === 0))
    errors.push(
      "assets preferences.approvals.reset_drop_margin: expected a number above 0 and at most 100",
    );
  const models = new Set(catalogModels(catalog).map((model) => model.get("id")));
  const efforts = emergencyEfforts(catalog);
  const pools = assets.get("providers");
  const listed = new Set(
    (Array.isArray(pools) ? pools : []).map((pool) =>
      pool instanceof Map ? pool.get("id") : undefined,
    ),
  );
  for (const key of KEYS) {
    const entries = preference(assets, key);
    const location = `assets preferences.${key}`;
    if (entries === undefined) continue;
    if (!Array.isArray(entries)) {
      errors.push(
        `${location}: must be a list of targets or maps with target and optional until and when`,
      );
      continue;
    }
    const fast = key === "approved_fast";
    for (const entry of entries) {
      const target = entry instanceof Map ? entry.get("target") : entry;
      const found = targetProvider(target, fast, models, efforts);
      const shape = entry instanceof Map ? entryError(entry, fast) : undefined;
      const error = shape ?? found.error;
      if (error !== undefined) {
        errors.push(`${location}: invalid ${reprYaml(entry)} (${error})`);
        continue;
      }
      const until = entry instanceof Map ? entry.get("until") : undefined;
      if (typeof until === "string" && RESET.test(until) && !KNOWN_WINDOW.test(until))
        deferNow("approval reset window needs Python's report");
      if (found.provider !== undefined && !listed.has(found.provider)) missing.add(found.provider);
    }
  }
  return { errors, missing: [...missing].toSorted() };
}

const approvalError = (error: string): boolean => error.startsWith("assets preferences.approved_");

export function approvalAction(errors: readonly string[], path: string): string | undefined {
  const empty = errors.find((error) => approvalError(error) && error.endsWith(": empty list)"));
  if (errors.some(approvalError) && !PRINTABLE_PATH.test(path))
    deferNow("approval error path needs Python's report");
  const rerun = `rerun orch.py check --assets ${shellQuote(path)}`;
  const binding = errors.find(
    (error) => approvalError(error) && error.includes("(invalid binding:"),
  );
  if (binding !== undefined)
    return `action: in ${binding.split(":", 1)[0]}, remove the grant and ask the owner for a new approval; ${rerun}`;
  if (empty !== undefined) {
    const field = empty.slice(empty.lastIndexOf(" (") + 2).split(":", 1)[0];
    return `action: in ${empty.split(":", 1)[0]}, fill ${field} or omit the key to match any value; ${rerun}`;
  }
  const first = errors[0];
  if (
    first !== undefined &&
    errors.every(
      (error) => approvalError(error) || error.startsWith("assets preferences.approvals."),
    )
  )
    return `action: fix ${first.split(":", 1)[0]} and ${rerun}`;
  return undefined;
}
