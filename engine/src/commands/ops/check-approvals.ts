import { preference, pyRepr, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { PROVIDER_ID } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { catalogModels } from "../../reviewer-selection/catalog.ts";
import { emergencyEfforts, requirePortableApprovals } from "../../reviewer-selection/entry.ts";
import { CAP, more, shellQuote, width } from "../../supervision/text.ts";
import { deferNow } from "../selection/types.ts";
import {
  approvalScopes,
  approvalStamp,
  bindingError,
  bindingMatches,
  knownResetWindow,
  validPercent,
} from "./check-approval-scopes.ts";
import { reprYaml } from "./check-provider-report.ts";

const KEYS = ["approved_emergency", "approved_fast"] as const;
const RESET = pythonRegex(String.raw`^reset(?::[A-Za-z0-9][A-Za-z0-9_-]*)?\Z`);
const PRINTABLE_PATH = pythonRegex(String.raw`^[ -~]*\Z`);
const WHEN = new Map<string, readonly string[]>([
  ["complexity", ["trivial", "standard", "hard", "frontier"]],
  ["risk", ["low", "medium", "high"]],
  ["role", ["implementer", "reviewer", "orchestrator"]],
]);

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
  return approvalStamp(value) === undefined
    ? `${field} must be an ISO 8601 timestamp with offset`
    : undefined;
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
    allowed.add("backstop").add("bound");
    if (entry.has("bound")) {
      const error = bindingError(entry.get("bound"));
      if (error !== undefined) return `invalid binding: ${error}`;
    }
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
  models: ReadonlyMap<YamlValue | undefined, YamlMap>,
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

type EntryReport = { error?: string; provider?: string; window?: string };

function entryReport(
  entry: YamlValue,
  key: (typeof KEYS)[number],
  models: ReadonlyMap<YamlValue | undefined, YamlMap>,
  efforts: ReadonlySet<string | null>,
  assets: YamlMap,
): EntryReport {
  const fast = key === "approved_fast";
  if (!(entry instanceof Map)) {
    const found = targetProvider(entry, fast, models, efforts);
    return found.error === undefined
      ? found
      : { error: `invalid ${reprYaml(entry)} (${found.error})` };
  }
  const target = entry.get("target");
  const found = targetProvider(target, fast, models, efforts);
  const error = entryError(entry, fast) ?? found.error;
  if (error !== undefined) return { error: `invalid ${reprYaml(entry)} (${error})` };
  if (typeof target !== "string") return found;
  const modelId = target.lastIndexOf("@");
  const model = fast ? undefined : models.get(modelId < 0 ? target : target.slice(0, modelId));
  const scopes = () =>
    approvalScopes(assets, target.endsWith(":*") ? target.slice(0, -2) : target, model);
  const until = entry.get("until");
  if (until === "next-reset" && entry.has("bound") && !bindingMatches(entry.get("bound"), scopes()))
    return { error: `invalid ${pyRepr(target)} (invalid binding: no matching quota scope)` };
  if (
    typeof until === "string" &&
    until.startsWith("reset:") &&
    !knownResetWindow(until.slice(6), scopes())
  )
    return { ...found, window: `${key} ${target} (${until})` };
  return found;
}

export function approvalReport(
  assets: YamlMap,
  catalog: YamlMap,
): { errors: string[]; missing: string[]; windows: string[] } {
  requirePortableApprovals(assets);
  const errors: string[] = [];
  const missing = new Set<string>();
  const windows = new Set<string>();
  const margin = preference(assets, "approvals.reset_drop_margin");
  if (margin !== undefined && (!validPercent(margin) || margin === 0))
    errors.push(
      "assets preferences.approvals.reset_drop_margin: expected a number above 0 and at most 100",
    );
  const models = new Map(catalogModels(catalog).map((model) => [model.get("id"), model]));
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
    for (const entry of entries) {
      const { error, provider, window } = entryReport(entry, key, models, efforts, assets);
      if (error !== undefined) errors.push(`${location}: ${error}`);
      if (window !== undefined) windows.add(window);
      if (provider !== undefined && !listed.has(provider)) missing.add(provider);
    }
  }
  return { errors, missing: [...missing].toSorted(), windows: [...windows].toSorted() };
}

export function approvalWindowWarning(windows: readonly string[], full: boolean): string[] {
  if (windows.length === 0) return [];
  const label = "warning: unknown approval reset windows";
  if (full) return [label + ": " + windows.join(", ")];
  const visible: string[] = [];
  let used = label.length;
  for (const window of windows.slice(0, CAP)) {
    used += width(window) + 2;
    if (visible.length > 0 && used > 240) break;
    visible.push(window);
  }
  const hidden = windows.length - visible.length;
  if (hidden > 0) visible.push(more(hidden));
  return [label + ": " + visible.join("; ")];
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
