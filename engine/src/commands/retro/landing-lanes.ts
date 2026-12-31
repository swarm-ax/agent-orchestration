import { lstatSync, readFileSync } from "node:fs";

import { deferNow } from "../../commands-retro/types.ts";
import { parseYaml, strip, type YamlValue } from "../../core/yaml.ts";
import { pyPrintable } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { shellQuote } from "../../supervision/text.ts";
import { globRegExp, hasGlobMagic } from "../review/glob.ts";
import { isCommitSha, type Git } from "../review/refs.ts";
import {
  gitlinkIsHighRisk,
  riskPathMatcher,
  type ChangedPath,
  type HighRiskRule,
  type RiskMatcher,
} from "../review/risk-paths.ts";
import { shellWords } from "../shared/shell-words.ts";

function isAbsent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export { pyPrintable } from "../../host/text.ts";
export { shellQuote } from "../../supervision/text.ts";
export { changedPaths, UnclassifiedDiff, UndecodablePath } from "../review/risk-paths.ts";

export type RetroLane = "direct" | "reviewed-pr" | "owner-decision";

const RETRO_LANES: readonly string[] = ["direct", "reviewed-pr", "owner-decision"];
const RETRO_DEFAULT_LANE: RetroLane = "reviewed-pr";

const OUTER_TICKS = pythonRegex("^`([^`]+)`\\Z");
const MD_LINK = pythonRegex(String.raw`!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)`);
const BRACE_GROUP = pythonRegex(String.raw`\{[^}]*\}`);
const WHITESPACE = pythonRegex(String.raw`\s`);
const JSON_KEY = pythonRegex(String.raw`("(?:[^"\\]|\\.)*")(?=\s*:)`);

function isRetroLane(value: unknown): value is RetroLane {
  return typeof value === "string" && RETRO_LANES.includes(value);
}

function laneRank(lane: RetroLane): number {
  return RETRO_LANES.indexOf(lane);
}

export function maxLane(left: RetroLane, right: RetroLane): RetroLane {
  return laneRank(left) >= laneRank(right) ? left : right;
}

function hasDuplicateJsonKeys(raw: string): boolean {
  const keys = raw.split(JSON_KEY).filter((_, idx) => idx % 2 === 1);
  try {
    return new Set(keys.map((key) => String(JSON.parse(key)))).size !== keys.length;
  } catch {
    return false;
  }
}

function splitPolicyItems(text: string): string[] {
  const items: string[] = [];
  let buf = "";
  let paren = 0;
  let bracket = 0;
  let inTick = false;
  for (const ch of text) {
    if (inTick) {
      buf += ch;
      if (ch === "`") inTick = false;
      continue;
    }
    if (ch === "`") inTick = true;
    else if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (ch === ";" && paren === 0 && bracket === 0) {
      const item = strip(buf);
      if (item !== "") items.push(item);
      buf = "";
      continue;
    }
    buf += ch;
  }
  const tail = strip(buf);
  if (tail !== "") items.push(tail);
  return items;
}

function countChar(text: string, target: string): number {
  let count = 0;
  for (const ch of text) if (ch === target) count += 1;
  return count;
}

function parseSourceItem(raw: string): HighRiskRule | undefined {
  const path = strip(raw);
  if (path === "" || MD_LINK.test(path)) return undefined;
  const badChars =
    path.startsWith("/") ||
    path.startsWith("~") ||
    path.includes("\\") ||
    WHITESPACE.test(path) ||
    path.includes("*") ||
    path.includes("?") ||
    path.split("/").includes("..");
  return badChars ? undefined : { kind: "source", value: path };
}

function parseGlobItem(item: string): HighRiskRule | undefined {
  if (item.includes("{") || item.includes("}")) return undefined;
  if (MD_LINK.test(item) || item.replace(BRACE_GROUP, "").includes(",") || WHITESPACE.test(item))
    return undefined;
  const badGlob =
    item.startsWith("/") ||
    item.startsWith("~") ||
    item.split("/").includes("..") ||
    item.includes("***") ||
    item.includes(":") ||
    countChar(item, "[") !== countChar(item, "]") ||
    item.includes("[]");
  return badGlob ? undefined : { kind: "glob", value: item };
}

function parseHighRiskItem(item: string): HighRiskRule | undefined {
  if (item.startsWith("source:")) return parseSourceItem(item.slice(7));
  if (item.startsWith("class:")) {
    const phrase = strip(item.slice(6));
    return phrase === "" ? undefined : { kind: "class", value: phrase };
  }
  return parseGlobItem(item);
}

/** Port of `orch_policy_parser._parse_high_risk_field(..., check_fs=False)`. */
function parseHighRiskField(raw: string): HighRiskRule[] | undefined {
  const rules: HighRiskRule[] = [];
  for (const item of splitPolicyItems(raw)) {
    const rule = parseHighRiskItem(item);
    if (rule === undefined) return undefined;
    rules.push(rule);
  }
  return rules;
}

export function isValidHighRiskField(raw: string): boolean {
  return parseHighRiskField(raw) !== undefined;
}

function hasNegatedGlobClass(glob: string): boolean {
  for (let i = 0; i < glob.length; i++) {
    if (glob[i] !== "[") continue;
    const end = glob.indexOf("]", i + 1);
    if (end <= i + 1) continue;
    if (glob[i + 1] === "!" || glob[i + 1] === "^") return true;
    if (!glob.slice(i + 1, end).includes("/")) i = end;
  }
  return false;
}

function hasPathGlobError(glob: string): boolean {
  if (hasNegatedGlobClass(glob)) return true;
  const normalized = glob.startsWith("./") ? glob.slice(2) : glob;
  return (
    normalized === "" ||
    glob.startsWith("!") ||
    glob.includes("//") ||
    normalized.split("/").includes(".")
  );
}

function isSafeLaneGlob(glob: string): boolean {
  if (glob === "" || glob.includes("\\") || !pyPrintable(glob)) return false;
  const parsed = parseHighRiskField(glob);
  if (
    parsed === undefined ||
    parsed.length !== 1 ||
    parsed[0]?.kind !== "glob" ||
    parsed[0].value !== glob
  )
    return false;
  try {
    globRegExp(glob.startsWith("./") ? glob.slice(2) : glob);
    return true;
  } catch {
    return false;
  }
}

function isValidAutoActivatingExclude(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (const glob of value) {
    if (
      typeof glob !== "string" ||
      glob.startsWith("./") ||
      glob.includes("\\") ||
      !pyPrintable(glob) ||
      hasPathGlobError(glob)
    )
      return false;
    const parsed = parseHighRiskField(glob);
    if (
      parsed === undefined ||
      parsed.length !== 1 ||
      parsed[0]?.kind !== "glob" ||
      parsed[0].value !== glob
    )
      return false;
    try {
      globRegExp(glob);
    } catch {
      return false;
    }
  }
  return true;
}

/** Port of `orch_policy_schema.parse_retro_policy` for `Retro lanes`. */
export function parseRetroLanes(raw: string): ReadonlyMap<string, RetroLane> | undefined {
  if (hasDuplicateJsonKeys(raw)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const rules = new Map<string, RetroLane>();
  for (const [glob, lane] of Object.entries(parsed as Record<string, unknown>)) {
    if (!isRetroLane(lane)) return undefined;
    if (glob !== "default" && !isSafeLaneGlob(glob)) return undefined;
    rules.set(glob, lane);
  }
  return rules;
}

/** Port of `orch_policy_schema.parse_retro_policy` for `Retro land`. */
export function parseRetroLand(raw: string): string | undefined {
  const inner = OUTER_TICKS.exec(raw)?.[1];
  const command = inner === undefined ? raw : strip(inner);
  if (command === "" || command.includes("`") || !pyPrintable(command)) return undefined;
  const argv = shellWords(command);
  return Array.isArray(argv) && (argv[0] ?? "") !== "" ? command : undefined;
}

function yamlObjectField(map: YamlValue | undefined, key: string): YamlValue | undefined {
  return map instanceof Map ? map.get(key) : undefined;
}

/** Reads `preferences.retro.default_lane` from `assetsPath`, or `undefined` when invalid. */
export function retroDefaultLane(assetsPath: string): RetroLane | undefined {
  if (isAbsent(assetsPath)) return RETRO_DEFAULT_LANE;
  let parsed: YamlValue;
  try {
    parsed = parseYaml(readFileSync(assetsPath, "utf8"));
  } catch {
    return undefined;
  }
  const retro = yamlObjectField(yamlObjectField(parsed, "preferences"), "retro");
  if (retro === undefined || retro === null) return RETRO_DEFAULT_LANE;
  if (!(retro instanceof Map)) return undefined;
  const raw = retro.get("default_lane");
  if (raw === undefined) return RETRO_DEFAULT_LANE;
  return isRetroLane(raw) ? raw : undefined;
}

const KNOWN_REVIEW_OPTIONS: ReadonlySet<string> = new Set([
  "max_rounds",
  "stop_on_regression",
  "post_cap_fix_review",
  "round_counting",
  "on_cap",
  "block_followups_before_cap",
  "reviewer_runs_ci_suites",
  "followup_target",
  "chain_automatic_merges",
  "changelog_fragment_dir",
  "auto_activating_exclude",
  "hygiene_paths",
  "text_only_paths",
  "after_cap_blocking",
  "after_cap_nonblocking",
  "max_self_passes",
  "cross_family_high_risk",
  "allow_authorized_exception",
  "by_harness",
]);

/** Compiles `High risk` and `Review-options.auto_activating_exclude` from policy fields. */
export function retroRiskMatcher(fields: ReadonlyMap<string, string>): RiskMatcher | undefined {
  const rawRisk = fields.get("High risk");
  if (rawRisk === undefined) return undefined;
  const rules = parseHighRiskField(rawRisk);
  if (rules === undefined) return undefined;
  let autoActivatingExclude: string[] | undefined;
  const hasAuto = rules.some((rule) => rule.kind === "class" && rule.value === "auto-activating");
  const rawOptions = hasAuto ? fields.get("Review-options") : undefined;
  if (rawOptions !== undefined) {
    let record: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(rawOptions);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed))
        record = parsed as Record<string, unknown>;
    } catch {
      record = undefined;
    }
    const list = record?.auto_activating_exclude;
    if (record !== undefined && list !== undefined) {
      for (const key of Object.keys(record)) {
        if (key !== "auto_activating_exclude" && KNOWN_REVIEW_OPTIONS.has(key))
          deferNow("Review-options has another known key alongside auto_activating_exclude");
      }
      if (isValidAutoActivatingExclude(list)) autoActivatingExclude = list;
    }
  }
  return riskPathMatcher({ rules, autoActivatingExclude });
}

type CompiledRule = { glob: string; pattern: RegExp; lane: RetroLane };

/** Port of `orch_retro_paths._retro_classify_paths`. */
function classifyRetroPaths(
  rules: ReadonlyMap<string, RetroLane>,
  fallbackLane: RetroLane,
  risk: RiskMatcher | undefined,
  paths: readonly string[],
  subtrees: ReadonlySet<string>,
): RetroLane {
  const defaultLane = rules.get("default") ?? fallbackLane;
  const patterns: CompiledRule[] = [];
  rules.forEach((lane, rawGlob) => {
    if (rawGlob === "default") return;
    const glob = rawGlob.startsWith("./") ? rawGlob.slice(2) : rawGlob;
    patterns.push({ glob, pattern: globRegExp(glob), lane });
  });
  const subtreePatterns = patterns.filter(
    ({ glob }) => glob.endsWith("/") || glob.endsWith("**") || !hasGlobMagic(glob),
  );
  let result: RetroLane | undefined;
  for (const path of paths) {
    const isSubtree = subtrees.has(path);
    const matches: RetroLane[] = [];
    for (const rule of patterns) {
      if (rule.pattern.test(path)) matches.push(rule.lane);
      if (isSubtree && gitlinkIsHighRisk(path, [rule.glob], new Set())) matches.push(rule.lane);
    }
    if (isSubtree && !subtreePatterns.some((rule) => rule.pattern.test(`${path}/`)))
      matches.push(defaultLane);
    let lane = matches.length === 0 ? defaultLane : matches.reduce(maxLane);
    if (risk !== undefined && risk(path, isSubtree)) lane = maxLane(lane, "reviewed-pr");
    result = result === undefined ? lane : maxLane(result, lane);
  }
  return result ?? defaultLane;
}

/** Classifies committed diff changes, including gitlink entry-level promotion. */
export function classifyLandingChanges(
  rules: ReadonlyMap<string, RetroLane>,
  fallbackLane: RetroLane,
  risk: RiskMatcher | undefined,
  changes: readonly ChangedPath[],
): RetroLane {
  const paths = changes.map((entry) => entry.path);
  const subtrees = new Set(changes.filter((entry) => entry.gitlink).map((entry) => entry.path));
  let final = classifyRetroPaths(rules, fallbackLane, risk, paths, subtrees);
  if (subtrees.size > 0) {
    const entryLane = classifyRetroPaths(rules, fallbackLane, risk, [...subtrees], new Set());
    final = maxLane(final, entryLane);
  }
  return final;
}

/** Port of `orch_landing_preflight._landing_merge_base`. */
export function landingMergeBase(git: Git, base: string, head: string): string | undefined {
  const res = git(["merge-base", "--all", base, head]);
  const out = res.stdout.trim();
  return res.code === 0 && isCommitSha(out) ? out : undefined;
}

/** Port of `orch_retro._retro_verification`. */
export function retroVerification(
  value: string,
  base: string,
  head: string,
  repoDir: string | undefined,
  orch: readonly string[] = ["orch.py"],
): string {
  if (value !== "required-checks") return `run \`${value}\` on this final revision before landing`;
  const args = ["--ref", "<ref>", "--risk", "<risk>", "--base", base, "--head", head];
  if (repoDir !== undefined) args.push("--repo", repoDir);
  const cmd = (parts: readonly string[]) => [...orch, ...parts].map(shellQuote).join(" ");
  const manual = cmd(["land-check", ...args]);
  const adapter = cmd([
    "land-check",
    ...args,
    "--adapter",
    "<adapter>",
    "--target",
    "<target>",
    "--operation",
    "merge",
  ]);
  const item = cmd(["item", "<plan>", "<id>", "--state", "<done-state>"]);
  return (
    `land with ${adapter}; the forge's required checks are the verifier; ` +
    `without an adapter, preflight with ${manual}, ` +
    "then merge through the forge's enforced required checks on that head; " +
    `if tracked in a plan, record the outcome with ${item}`
  );
}
