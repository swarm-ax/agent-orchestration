// Pure TS hygiene-delta classifier and `hygiene_paths` validator, matching
// `is_hygiene_delta` in `orch_review_carb.py` and `_auto_activating_exclusions` in
// `orch_policy_schema.py`: every changed file in `base..head` must match `hygiene_paths`
// and none may match `High risk` (explicit globs, `source:`, or `class:auto-activating`).
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { isPrintableText } from "../landing/forge/forge-text.ts";
import { splitItems } from "../selection/policy-fields.ts";
import { globMatch, globRegExp } from "./glob.ts";
import { isMap, type Row } from "./projection.ts";
import { isSafeRef, type Git } from "./refs.ts";
import {
  highRiskRules,
  parseRawDiff,
  riskPathMatcher,
  type ChangedPath,
  type HighRiskRule,
} from "./risk-paths.ts";

export const DEFAULT_HYGIENE_PATHS: readonly string[] = [];

const DIFF_ARGS =
  "diff --raw --no-renames --no-ext-diff --no-textconv --ignore-submodules=none -z".split(" ");
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const MD_LINK = pythonRegex(String.raw`!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)`);
const CONTROL_OR_SPACE = pythonRegex(String.raw`[\x00-\x1f\x7f\s]`);
const BAD_PREFIXES = ["./", "!", "/", "~"];
const BAD_SUBSTRINGS = ["\\", "//", "***", ":", "{", "}", ",", "[]"];

export interface HygieneDeltaOptions {
  readonly highRiskPatterns?: string | readonly string[];
}

function normalizePattern(entry: string): string {
  let value = strip(entry);
  if (value.startsWith("./")) value = value.slice(2);
  if (value.startsWith("source:")) {
    value = strip(value.slice("source:".length));
    if (value.startsWith("./")) value = value.slice(2);
  }
  return value;
}

function collectStringPatterns(items: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const trimmed = strip(item);
    if (trimmed === "" || trimmed.startsWith("class:")) continue;
    out.push(normalizePattern(item));
  }
  return out;
}

function extractRulePattern(item: unknown): string | undefined {
  if (isMap(item)) {
    if ((item.kind === "glob" || item.kind === "source") && typeof item.value === "string") {
      const val = normalizePattern(item.value);
      return val === "" ? undefined : val;
    }
    return undefined;
  }
  if (typeof item === "string") {
    const trimmed = strip(item);
    if (trimmed !== "" && !trimmed.startsWith("class:")) return normalizePattern(item);
  }
  return undefined;
}

function extractHighRiskPatterns(
  policy: Row,
  highRiskPatterns?: string | readonly string[],
): string[] {
  if (highRiskPatterns !== undefined) {
    const rawItems =
      typeof highRiskPatterns === "string" ? highRiskPatterns.split(";") : highRiskPatterns;
    return collectStringPatterns(rawItems);
  }
  const raw = policy["High risk"];
  if (typeof raw === "string") return raw === "" ? [] : collectStringPatterns(raw.split(";"));
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const pat = extractRulePattern(item);
    if (pat !== undefined) out.push(pat);
  }
  return out;
}

function matchesPattern(path: string, pattern: string): boolean {
  const normPath = path.startsWith("./") ? path.slice(2) : path;
  const normPat = normalizePattern(pattern);
  if (normPat === "") return false;
  if (normPat.endsWith("/")) return normPath.startsWith(normPat);
  return globMatch(normPat, normPath);
}

function structuredRiskRules(policy: Row): readonly HighRiskRule[] | undefined {
  const raw = policy["High risk"];
  if (typeof raw === "string") {
    const parsed = highRiskRules(raw);
    return parsed.length > 0 ? parsed : undefined;
  }
  if (!Array.isArray(raw)) return undefined;
  const rules: HighRiskRule[] = [];
  for (const item of raw) {
    if (
      isMap(item) &&
      (item.kind === "class" || item.kind === "source" || item.kind === "glob") &&
      typeof item.value === "string"
    ) {
      rules.push({ kind: item.kind, value: item.value });
    }
  }
  return rules.length > 0 ? rules : undefined;
}

function hasNegatedGlobClass(glob: string): boolean {
  for (let i = 0; i < glob.length; i++) {
    if (glob[i] !== "[") continue;
    const end = glob.indexOf("]", i + 1);
    if (end > i + 1) {
      const next = glob[i + 1];
      if (next === "!" || next === "^") return true;
      if (!glob.slice(i + 1, end).includes("/")) i = end;
    }
  }
  return false;
}

function hasBalancedBrackets(glob: string): boolean {
  let open = 0;
  let close = 0;
  for (const ch of glob) {
    if (ch === "[") open++;
    else if (ch === "]") close++;
  }
  return open === close;
}

function validHygieneGlob(glob: unknown): boolean {
  if (typeof glob !== "string" || glob === "") return false;
  if (BAD_PREFIXES.some((prefix) => glob.startsWith(prefix))) return false;
  if (BAD_SUBSTRINGS.some((part) => glob.includes(part))) return false;
  if (CONTROL_OR_SPACE.test(glob) || hasNegatedGlobClass(glob)) return false;
  if (!isPrintableText(glob) || MD_LINK.test(glob) || splitItems(glob)[0] !== glob) return false;
  const parts = glob.split("/");
  if (parts.includes(".") || parts.includes("..") || !hasBalancedBrackets(glob)) return false;
  try {
    globRegExp(glob);
  } catch {
    return false;
  }
  return true;
}

/** Validates `Review-options.hygiene_paths` matching `_auto_activating_exclusions`. */
export function validHygienePaths(value: unknown): boolean {
  return Array.isArray(value) && value.every(validHygieneGlob);
}

function stringList(value: unknown): readonly string[] | undefined {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : undefined;
}

function diffFiles(git: Git, base: unknown, head: unknown): readonly ChangedPath[] {
  if (!isSafeRef(base) || !isSafeRef(head)) return [];
  try {
    const result = git([...DIFF_ARGS, base, head, "--"]);
    if (result.code !== 0) return [];
    const decoded = UTF8_FATAL.decode(result.stdoutBytes);
    return parseRawDiff(decoded).filter((entry) => entry.path !== "");
  } catch {
    return [];
  }
}

/** Return true iff every changed file in `base..head` is in `hygiene_paths` and none is High risk. */
export function isHygieneDelta(
  git: Git,
  base: unknown,
  head: unknown,
  policy: unknown,
  options?: HygieneDeltaOptions,
): boolean {
  const files = diffFiles(git, base, head);
  if (files.length === 0) return false;

  const pol: Row = isMap(policy) ? policy : {};
  const reviewOpts: Row = isMap(pol["Review-options"]) ? pol["Review-options"] : {};
  const rawHygiene = reviewOpts.hygiene_paths;
  const hygienePaths =
    rawHygiene === undefined || rawHygiene === null
      ? DEFAULT_HYGIENE_PATHS
      : (stringList(rawHygiene) ?? []);
  if (hygienePaths.length === 0) return false;

  const autoActivatingExclude = stringList(reviewOpts.auto_activating_exclude);
  const rules = options?.highRiskPatterns === undefined ? structuredRiskRules(pol) : undefined;
  const riskMatcher =
    rules !== undefined ? riskPathMatcher({ rules, autoActivatingExclude }) : undefined;
  const riskPatterns =
    riskMatcher === undefined ? extractHighRiskPatterns(pol, options?.highRiskPatterns) : [];

  return files.every(
    ({ path, gitlink }) =>
      !riskPatterns.some((pat) => matchesPattern(path, pat)) &&
      !(riskMatcher !== undefined && riskMatcher(path, gitlink)) &&
      hygienePaths.some((pat) => matchesPattern(path, pat)),
  );
}
