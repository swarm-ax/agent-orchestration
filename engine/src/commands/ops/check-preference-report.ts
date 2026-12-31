import { preference, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { HARNESS_ID } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { resetZone } from "../assets/reset-zone.ts";
import { pyIsPrintable } from "../landing/forge/forge-text.ts";
import { validWaiver } from "../landing/review-waiver.ts";
import { asMap, validScale } from "../selection/severity.ts";
import { deferNow } from "../selection/types.ts";
import { oneOf, type Rule } from "./check-prefs.ts";
import { reprYaml } from "./check-provider-report.ts";

const flag: Rule = (v) => typeof v === "boolean";
const retryCount: Rule = (v) => Number.isInteger(v) && Number(v) >= 0;
const natural: Rule = (v) => retryCount(v) && Number(v) <= 2 ** 31 - 1;
const positive: Rule = (v) => natural(v) && v !== 0;
const language: Rule = (v) =>
  typeof v === "string" && pythonRegex(String.raw`^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*\Z`).test(v);
const argv: Rule = (v) =>
  Array.isArray(v) && v.length > 0 && v.every((arg) => typeof arg === "string" && arg !== "");
const mapOf =
  (key: RegExp, rule: Rule): Rule =>
  (v) =>
    v instanceof Map && [...v].every(([name, item]) => key.test(name) && rule(item));
const uniqueList =
  (rule: Rule): Rule =>
  (v) =>
    Array.isArray(v) && new Set(v).size === v.length && v.every(rule);

const timezone: Rule = (v) => v === "local" || resetZone(v) !== undefined;
const stalls = mapOf(pythonRegex(String.raw`^[a-z][a-z0-9_-]*\Z`), positive);
const signals = mapOf(pythonRegex(String.raw`^[\w.-]+\Z`), argv);
const blocking = uniqueList(oneOf("regression-vs-base security data-loss"));
const nonblocking: Rule = (v) =>
  Array.isArray(v) && v.includes("follow-up") && uniqueList(oneOf("follow-up accepted-risk"))(v);
const waivers: Rule = (v) => Array.isArray(v) && v.every(validWaiver);
const prodChanges = oneOf("delegate direct-on-incident ask");
const bypass = oneOf("off critical high medium low");
const fields: readonly (readonly [string, Rule, string])[] = [
  ["severity_scale", validScale, "map of P0 through P4 to non-empty one-line definitions"],
  ["select.count_design_blocks", flag, "boolean"],
  ["ledger.repo_aliases", (v) => v instanceof Map, "map of old names to canonical repo names"],
  ["ledger.daily_min_ratio", (v) => typeof v === "number" && v >= 0 && v <= 1, "number in [0, 1]"],
  ["ledger.daily_min_baseline_rows", positive, "positive integer"],
  ["ledger.daily_timezone", timezone, "local or an IANA time zone"],
  ["tick.interval_minutes", positive, "positive integer"],
  ["tick.jitter_seconds", natural, "non-negative integer"],
  ["tick.stall_minutes", positive, "positive integer"],
  ["tick.stall_minutes_by_work_type", stalls, "map of work types to positive minutes"],
  ["tick.max_quiet_ticks", positive, "positive integer"],
  ["tick.pr_hold_hours", positive, "positive integer"],
  ["tick.signal_timeout_seconds", positive, "positive integer"],
  ["tick.signals", signals, "map of names to non-empty lists of strings"],
  ["review.max_rounds", positive, "positive integer"],
  [
    "review.after_cap_blocking",
    blocking,
    "list of distinct regression-vs-base, security, or data-loss classes",
  ],
  [
    "review.after_cap_nonblocking",
    nonblocking,
    "list containing follow-up and optionally accepted-risk",
  ],
  ["review.max_self_passes", retryCount, "non-negative integer"],
  ["review.cross_family_high_risk", (v) => flag(v) || v === "strict", 'boolean or "strict"'],
  [
    "review.authorized_exceptions",
    waivers,
    "list of approved repository, item, range and approval links",
  ],
  ["owner_language", language, "language tag or null"],
  ["report_acks", flag, "boolean"],
  ["prod_changes", prodChanges, "delegate, direct-on-incident, or ask"],
  ["prod_window_override", oneOf("ask allow"), "ask or allow"],
  ["retro.max_groups_per_day", positive, "positive integer"],
  ["retro.min_gap_hours", natural, "non-negative integer"],
  ["retro.bypass_severity", bypass, "off, critical, high, medium, low"],
  ["board.language", language, "language tag"],
  ["board.stale_hours", positive, "positive integer"],
  ["board.owner_question_reminder_hours", positive, "positive integer"],
];

function without(scope: YamlMap, path: string): void {
  const [first = "", second] = path.split(".");
  if (second === undefined) scope.delete(first);
  else if (asMap(scope.get(first)).has(second)) {
    const copy = new Map(asMap(scope.get(first)));
    copy.delete(second);
    scope.set(first, copy);
  }
}

function scopeReport(
  assets: YamlMap,
  prefix: string,
): { copy: YamlMap; errors: string[]; phase: string[] } {
  const source = assets.get("preferences");
  if (source !== null && source !== undefined && !(source instanceof Map))
    deferNow("preferences need the full check");
  const copy = new Map(asMap(source));
  const errors: string[] = [];
  for (const [path, valid, expected] of fields) {
    const value = preference(assets, path);
    if (value === undefined) continue;
    const invalid = value !== null && !valid(value);
    if (invalid) errors.push(`${prefix}.${path}: expected ${expected}`);
    if (invalid || path !== "ledger.repo_aliases") without(copy, path);
  }
  const phase: string[] = [];
  const overlap = preference(assets, "plans.overlap");
  if (overlap !== undefined) {
    if (!oneOf("off advisory hold")(overlap)) {
      const shown = typeof overlap === "string" ? overlap : reprYaml(overlap);
      phase.push(`${prefix}.plans.overlap: bad value ${shown} (expected off|advisory|hold)`);
    }
    without(copy, "plans.overlap");
  }
  return { copy, errors, phase };
}

export function preferenceReport(
  assets: YamlMap,
  path: string,
): {
  copy: YamlMap;
  read: string[];
  errors: string[];
  phase: string[];
  scopes: ReturnType<typeof scopeReport>[];
} {
  const read: string[] = [];
  const { copy, errors, phase } = scopeReport(assets, "assets preferences");
  const models = copy.get("models");
  if (copy.has("models") && !(models instanceof Map)) {
    read.push(`${path}: preferences.models: must be a map`);
    copy.delete("models");
  }
  const avoid = asMap(models).get("avoid");
  if (
    avoid !== undefined &&
    (!Array.isArray(avoid) ||
      avoid.some((v) => typeof v !== "string" || v.trim() === "" || !pyIsPrintable(v)))
  ) {
    read.push(`${path}: preferences.models.avoid: expected a list of non-empty strings`);
  }
  without(copy, "models.avoid");
  const scopes = overlayReports(assets.get("harnesses"), errors.length === 0 && phase.length === 0);
  return { copy, read, errors, phase, scopes };
}

function overlayReports(
  harnesses: YamlValue | undefined,
  baseValid: boolean,
): ReturnType<typeof scopeReport>[] {
  const scopes: ReturnType<typeof scopeReport>[] = [];
  if (!(harnesses instanceof Map)) {
    if (harnesses === undefined || harnesses === null) return scopes;
    deferNow("harnesses need the full check");
  }
  for (const name of harnesses.keys()) {
    const overlay = harnesses.get(name);
    if (
      !HARNESS_ID.test(name) ||
      !(overlay instanceof Map) ||
      overlay.size !== 1 ||
      !(overlay.get("preferences") instanceof Map) ||
      !baseValid
    )
      deferNow("harness layout needs the full check");
    const prefix = `assets harnesses.${name}.preferences`;
    const prefs = asMap(overlay.get("preferences"));
    if (
      [...prefs.keys()].some(
        (key) => !["severity_scale", "review", "retro", "dispatch"].includes(key),
      )
    )
      deferNow("harness preferences need the full check");
    const review = prefs.get("review");
    if (review !== undefined && !(review instanceof Map))
      deferNow("harness review needs the full check");
    const cross = asMap(review).get("cross_family_high_risk");
    if (cross !== undefined && !flag(cross) && cross !== "strict")
      deferNow("harness review needs the full check");
    scopes.push(scopeReport(overlay, prefix));
  }
  return scopes;
}
