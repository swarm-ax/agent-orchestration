// #617 P4a: the review options a round judges under, `_review_options` and `_text_only_paths`
// (orch_review_policy), over the assets view and a policy, with the `Review-options` checks of
// orch_policy_schema's `_PROCESS_MAPS`. A map that still holds `harnesses` was not projected: a named
// harness projects it here, else it defers. So does a continuation window the history reader could interpret differently.
import { isWholeDecimal, parseAssets, preference } from "../../core/assets.ts";
import { strip } from "../../core/yaml.ts";
import { effectiveAssets } from "../../host/harness-view.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { validHygienePaths } from "./hygiene-delta.ts";
import type { ReviewOptions } from "./outcome.ts";
import { isMap, truthy, type Row } from "./projection.ts";
import { Defer } from "./report-text.ts";
import { REVIEW_BLOCKING_CLASSES, REVIEW_NONBLOCKING_CLASSES } from "./report.ts";
import type { RoundAssets } from "./round-inputs.ts";

type Check = (value: unknown) => boolean;

const isInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value);
const positive: Check = (value) => isInt(value) && value > 0 && value <= 2 ** 31 - 1;
const retries: Check = (value) => isInt(value) && value >= 0;
const flag: Check = (value) => typeof value === "boolean";
const oneOf =
  (...values: readonly string[]): Check =>
  (value) =>
    typeof value === "string" && values.includes(value);
const crossFamily: Check = (value) => typeof value === "boolean" || value === "strict";
const PART = pythonRegex(String.raw`\A[\w.-]+\Z`);
/** `value.rstrip("/")`. */
const SLASHES = pythonRegex(String.raw`/+\Z`);
/** `_review_text_path`. */
const textPath: Check = (value) =>
  typeof value === "string" &&
  value
    .replace(SLASHES, "")
    .split("/")
    .every((part) => PART.test(part) && part !== "." && part !== "..");
/** `any(ord(c) < 32 for c in value)`. */
function hasControl(value: string): boolean {
  for (const char of value) if (char.charCodeAt(0) < 32) return true;
  return false;
}
/** `valid_followup_target`. */
const followupTarget: Check = (value) =>
  typeof value === "string" && strip(value) !== "" && !hasControl(value);
const distinct = (value: readonly unknown[]): boolean => new Set(value).size === value.length;
const blocking: Check = (value) =>
  Array.isArray(value) &&
  value.every((kind) => (REVIEW_BLOCKING_CLASSES as readonly unknown[]).includes(kind)) &&
  distinct(value);
const nonblocking: Check = (value) =>
  Array.isArray(value) &&
  value.every((kind) => (REVIEW_NONBLOCKING_CLASSES as readonly unknown[]).includes(kind)) &&
  value.includes("follow-up") &&
  distinct(value);
const SCOPE = pythonRegex(String.raw`\A[A-Za-z0-9][A-Za-z0-9._-]*\Z`);
/** `_review_harness_scopes` on the decoded value, whose objects are Maps. */
const harnessScopes: Check = (value) => {
  if (!(value instanceof Map)) return false;
  const scopes = value as Map<unknown, unknown>;
  for (const name of scopes.keys()) {
    const options = scopes.get(name);
    if (typeof name !== "string" || !SCOPE.test(name)) return false;
    if (!(options instanceof Map) || options.size !== 1) return false;
    if (!options.has("cross_family_high_risk")) return false;
    if (!crossFamily(options.get("cross_family_high_risk"))) return false;
  }
  return true;
};

/** `_PROCESS_MAPS["Review-options"]`. */
export const REVIEW_OPTION_CHECKS: Readonly<Record<string, Check>> = {
  auto_activating_exclude: validHygienePaths,
  hygiene_paths: validHygienePaths,
  max_rounds: positive,
  stop_on_regression: flag,
  post_cap_fix_review: oneOf("never", "once"),
  round_counting: oneOf("patch", "review"),
  on_cap: oneOf("final-review", "close-and-redesign", "ask"),
  block_followups_before_cap: flag,
  reviewer_runs_ci_suites: flag,
  followup_target: followupTarget,
  chain_automatic_merges: flag,
  changelog_fragment_dir: textPath,
  text_only_paths: (value) => Array.isArray(value) && value.every(textPath),
  after_cap_blocking: blocking,
  after_cap_nonblocking: nonblocking,
  max_self_passes: retries,
  cross_family_high_risk: crossFamily,
  allow_authorized_exception: flag,
  by_harness: harnessScopes,
};

/** Some callers supply an unannotated assets view. Recover the numeric spelling only
 * when a whole decimal or Unicode digits could change the integer check. */
export function integerPreference(assets: RoundAssets, section: string, key: string): unknown {
  const path = section + "." + key;
  const value = preference(assets.map, path);
  const parent = preference(assets.map, section);
  if (parent instanceof Map && isWholeDecimal(parent, key)) return undefined;
  if (
    !(typeof value === "number" && DECIMAL_LITERAL.test(assets.text)) &&
    !(typeof value === "string" && NON_ASCII_DIGIT.test(value))
  )
    return value === 0 ? 0 : value;
  const parsed = parseAssets(assets.text, "assets", undefined, true, true);
  if (!parsed.ok) return value;
  const read = parsed.assets.has("harnesses")
    ? effectiveAssets(parsed.assets, assets.harness ?? undefined).assets
    : parsed.assets;
  const source = preference(read, section);
  if (!(source instanceof Map)) return value;
  const raw = preference(read, path);
  if (raw !== value && typeof value !== "string") return value;
  return isWholeDecimal(source, key) ? undefined : raw;
}
const DECIMAL_LITERAL = pythonRegex(String.raw`\d\.\d`);
const NON_ASCII_DIGIT = pythonRegex(String.raw`(?![0-9])\d`);
const ODD_HOURS = pythonRegex(
  String.raw`continuation_hours(?!["']?[ \t]*:[ \t]*(?:0|[1-9][0-9]*)[ \t]*(?=[#,}\r\n]|$))`,
);

const map = (value: unknown): Row => (isMap(value) ? value : {});

/** `_text_only_paths(policy)`. */
function textOnlyPaths(project: Row): readonly unknown[] {
  const directory = project.changelog_fragment_dir;
  if (truthy(directory) && typeof directory !== "string")
    throw new Defer("changelog_fragment_dir is not a string");
  const fallback =
    typeof directory === "string" && directory !== "" ? [directory.replace(SLASHES, "") + "/"] : [];
  const paths = Object.hasOwn(project, "text_only_paths") ? project.text_only_paths : fallback;
  if (!Array.isArray(paths)) throw new Defer("text_only_paths is not a list");
  return paths;
}

/** `HarnessAssets` over a map whose reader did not project it. A null harness does not say that
 * nothing was detected, as some readers never look, so the overlay still defers there. */
function overlaid(assets: RoundAssets): RoundAssets {
  const { map: raw, text, harness } = assets;
  if (!raw.has("harnesses")) return assets;
  if (typeof harness !== "string") throw new Defer("harness overlays");
  const view = effectiveAssets(raw, harness);
  return { map: view.assets, text, harness, reviewRequirement: view.reviewRequirement };
}

/** The overlay's own requirement, which a stricter project one replaces or raises. */
function userRequirement(own: RoundAssets["reviewRequirement"], project: unknown): unknown {
  if (own === false && (project === true || project === "strict")) return null;
  return own === true && project === "strict" ? "strict" : (own ?? null);
}

/** `_review_options(assets, policy)`: `policy` holds plain values, `assets.harness` the view's harness. */
export function reviewOptions(source: RoundAssets, policy: Row): ReviewOptions & Row {
  const assets = overlaid(source);
  const pref = (key: string, fallback?: unknown): unknown => {
    const value =
      key === "max_self_passes" || key === "max_rounds"
        ? integerPreference(assets, "review", key)
        : preference(assets.map, "review." + key);
    if (typeof value === "number" && Math.abs(value) > Number.MAX_SAFE_INTEGER)
      throw new Defer("a review count past 2**53 or a double's range");
    return value === undefined ? fallback : value;
  };
  const hours = preference(assets.map, "history.continuation_hours");
  if (ODD_HOURS.test(assets.text) || (typeof hours === "number" && !positive(hours)))
    throw new Defer("a review count the YAML reader folds");
  const project = map(policy["Review-options"]);
  /** `project.get(key, fallback)`. */
  const own = (key: string, fallback: unknown): unknown =>
    Object.hasOwn(project, key) ? project[key] : fallback;
  /** `_process_option(project, key, preference, default, valid)`. */
  const option = (key: string, fallback: unknown, valid: Check): unknown => {
    const value = pref(key);
    return own(key, valid(value) ? value : fallback);
  };
  const harness = assets.harness ?? null;
  const scoped = harness === null ? {} : map(map(project.by_harness)[harness]);
  const requirement = Object.hasOwn(scoped, "cross_family_high_risk")
    ? scoped.cross_family_high_risk
    : userRequirement(assets.reviewRequirement, project.cross_family_high_risk);
  const post = own("post_cap_fix_review", pref("post_cap_fix_review", "never"));
  const paths = textOnlyPaths(project);
  return {
    block_other_in_delta: own("block_other_in_delta", false),
    max_orchestrator_hard_adjudications: own("max_orchestrator_hard_adjudications", 2),
    followup_target: option("followup_target", null, followupTarget),
    chain_automatic_merges: own("chain_automatic_merges", true),
    post_cap_fix_review: post,
    max_rounds: option("max_rounds", 3, positive) as number,
    round_counting: option("round_counting", "patch", oneOf("patch", "review")),
    on_cap: option("on_cap", "final-review", oneOf("final-review", "close-and-redesign", "ask")),
    stop_on_regression: option("stop_on_regression", true, flag) as boolean,
    block_followups_before_cap: option("block_followups_before_cap", false, flag),
    after_cap_blocking: option(
      "after_cap_blocking",
      REVIEW_BLOCKING_CLASSES.map((name): string => name),
      blocking,
    ),
    after_cap_nonblocking: option(
      "after_cap_nonblocking",
      REVIEW_NONBLOCKING_CLASSES.map((name): string => name),
      nonblocking,
    ),
    max_self_passes: option("max_self_passes", 2, retries),
    ...(paths.length > 0 ? { text_only_paths: paths } : {}),
    cross_family_high_risk: requirement ?? option("cross_family_high_risk", false, crossFamily),
    scoped_cross_family_requirement: requirement,
    allow_authorized_exception: option("allow_authorized_exception", false, flag),
  } as ReviewOptions & Row;
}
